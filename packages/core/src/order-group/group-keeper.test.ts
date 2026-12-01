import { describe, expect, it, vi } from 'vitest';
import { createStoppingState, stoppingView, type StoppingView } from '../gateway/stopping-state';
import type { GroupCreated, GroupDone, GroupRead, OrderClient } from '../kalshi/orders';
import type { PrivateGroupUpdate } from '../live/private-messages';
import {
  createGroupKeeper,
  GROUP_LIMIT,
  LIFTED_GROUP_LIMIT,
  LIMIT_AGAIN_FIRST_MS,
  LIMIT_AGAIN_MAX_MS,
  MAKE_AGAIN_FIRST_MS,
  MAKE_AGAIN_MAX_MS,
  ORDER_REFUSAL_REPLACE_MIN_MS,
  REPLACES_MAX,
  REPORT_AGAIN_MS,
  type TripWhy,
} from './group-keeper';

interface Timer {
  fn: () => void;
  ms: number;
  cleared: boolean;
  fired: boolean;
}

interface Deferred<T = GroupCreated> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}

function deferred<T = GroupCreated>(): Deferred<T> {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type Step = GroupCreated | 'reject' | 'sync-throw' | Deferred;
type ReadStep = GroupRead | 'reject' | 'sync-throw' | Deferred<GroupRead>;

interface SetupOptions {
  /** The slot's exchange index (default 0). */
  exchangeIndex?: number;
  held?: unknown;
  /** Whether a press is under way at the start (default false). */
  stopping?: boolean;
  steps?: Step[];
  /** The answers of `getGroup`, in order; an `ok` answer after them. */
  reads?: ReadStep[];
  throwLog?: boolean;
  throwReport?: boolean;
  throwTripped?: boolean;
  throwOnStatus?: boolean;
  throwSetTimer?: boolean;
  throwClearTimer?: boolean;
  stoppingOverride?: StoppingView;
  /** The answers of `updateGroupLimit`, in order; `done` after them. */
  updates?: UpdateStep[];
  /** What `capsLifted` answers at first (a function: its own answer; absent: no `capsLifted` option at all). */
  lifted?: boolean | (() => unknown);
}

type UpdateStep = GroupDone | 'reject' | 'sync-throw' | Deferred<GroupDone>;

const created = (orderGroupId: string): GroupCreated => ({ kind: 'created', orderGroupId });
const refused = (status: number, code: string): GroupCreated => ({ kind: 'refused', status, code: code as never });
/** A group at the limit in force while the caps hold (3 contracts): the start's check sets nothing. */
const ok = (orderGroupId: string): GroupRead => ({ kind: 'ok', group: { orderGroupId, contractsLimit: 300 } as never });
const notFound = (code: string): GroupRead => ({ kind: 'not-found', code: code as never });
const failed = (code: string): GroupRead => ({ kind: 'failed', code: code as never });
const upd = (eventType: PrivateGroupUpdate['eventType'], orderGroupId: string): PrivateGroupUpdate => ({ eventType, orderGroupId });

/** Lets every pending promise continuation run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function setup(opts: SetupOptions = {}) {
  const stopping = createStoppingState(opts.stopping ?? false);
  const steps: Step[] = [...(opts.steps ?? [])];
  let counter = 0;
  const createGroup = vi.fn((limit: number): Promise<GroupCreated> => {
    void limit;
    const step = steps.shift() ?? created(`DEFAULTGRP${++counter}`);
    if (step === 'sync-throw') throw new Error('sync boom');
    if (step === 'reject') return Promise.reject(new Error('boom'));
    if ('promise' in step) return step.promise;
    return Promise.resolve(step);
  });
  const reads: ReadStep[] = [...(opts.reads ?? [])];
  const getGroup = vi.fn((orderGroupId: string): Promise<GroupRead> => {
    const step = reads.shift() ?? ok(orderGroupId);
    if (step === 'sync-throw') throw new Error('sync boom');
    if (step === 'reject') return Promise.reject(new Error('boom'));
    if ('promise' in step) return step.promise;
    return Promise.resolve(step);
  });
  const updateSteps: UpdateStep[] = [...(opts.updates ?? [])];
  const updateGroupLimit = vi.fn((orderGroupId: string, limit: number): Promise<GroupDone> => {
    void orderGroupId;
    void limit;
    const step = updateSteps.shift() ?? { kind: 'done' as const };
    if (step === 'sync-throw') throw new Error('sync boom');
    if (step === 'reject') return Promise.reject(new Error('boom'));
    if ('promise' in step) return step.promise;
    return Promise.resolve(step);
  });
  const caps = { lifted: opts.lifted ?? false };
  /** The exchange index each `createGroup` and `updateGroupLimit` call named. */
  const madeAt: number[] = [];
  const updatedAt: number[] = [];
  const timers: Timer[] = [];
  const reports: { id: string; replaces: string[] | undefined }[] = [];
  const lines: string[] = [];
  /** The keeper's clock, set by the tests (milliseconds). */
  const clock = { t: 1_000_000 };
  let trips = 0;
  const tripWhys: TripWhy[] = [];
  const statuses: string[] = [];
  const pending = (): Timer[] => timers.filter((t) => !t.cleared && !t.fired);
  const fire = (t: Timer | undefined): void => {
    if (t === undefined) throw new Error('no timer to fire');
    t.fired = true;
    t.fn();
  };
  const keeper = createGroupKeeper({
    exchangeIndex: opts.exchangeIndex ?? 0,
    // The mocks keep their one- and two-argument shapes; the index each call named is recorded apart.
    orders: {
      createGroup: (limit: number, index: number) => {
        madeAt.push(index);
        return createGroup(limit);
      },
      getGroup,
      updateGroupLimit: (orderGroupId: string, limit: number, index: number) => {
        updatedAt.push(index);
        return updateGroupLimit(orderGroupId, limit);
      },
    } as Pick<OrderClient, 'createGroup' | 'getGroup' | 'updateGroupLimit'>,
    ...('lifted' in opts ? { capsLifted: () => (typeof caps.lifted === 'function' ? caps.lifted() : caps.lifted) as boolean } : {}),
    stopping: opts.stoppingOverride ?? stoppingView(stopping),
    held: 'held' in opts ? opts.held : [],
    report: (id, replaces) => {
      reports.push({ id, replaces });
      if (opts.throwReport) throw new Error('report boom');
    },
    tripped: (why) => {
      trips++;
      tripWhys.push(why);
      if (opts.throwTripped) throw new Error('tripped boom');
    },
    onStatus: () => {
      statuses.push(keeper.status());
      if (opts.throwOnStatus) throw new Error('status boom');
    },
    log: (line) => {
      lines.push(line);
      if (opts.throwLog) throw new Error('log boom');
    },
    setTimer: (fn, ms) => {
      if (opts.throwSetTimer) throw new Error('setTimer boom');
      const t: Timer = { fn, ms, cleared: false, fired: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      if (opts.throwClearTimer) throw new Error('clearTimer boom');
      (t as Timer).cleared = true;
    },
    now: () => clock.t,
  });
  return { keeper, stopping, createGroup, getGroup, updateGroupLimit, madeAt, updatedAt, caps, timers, pending, fire, reports, lines, trips: () => trips, tripWhys, statuses, steps, clock };
}

describe('the group keeper: the start', () => {
  it('uses the newest group main holds, saved at once, with no make', () => {
    const s = setup({ held: ['OLDGRP1', 'NEWGRP2'] });
    expect(s.keeper.orderGroupId()).toBe('NEWGRP2');
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([]);
    expect(s.pending()).toEqual([]);
    expect(s.lines).toContain('order group: the group main holds is used');
  });

  it('skips IDs that are not of the group form, with the line, and uses the newest usable one', () => {
    const s = setup({ held: ['GOODGRP1', 'bad id!', 42, null, 'GOODGRP2', 'x'.repeat(201)] });
    expect(s.keeper.orderGroupId()).toBe('GOODGRP2');
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.lines).toContain('order group: a group main holds is not of the expected form; it is not used');
  });

  it('makes a group when none of the held IDs is usable, with the line', async () => {
    const s = setup({ held: ['bad id!', 7], steps: [created('MADEGRP1')] });
    await flush();
    expect(s.lines).toContain('order group: a group main holds is not of the expected form; it is not used');
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
  });

  it.each([['a string', 'GOODGRP1'], ['an object', { a: 'GOODGRP1' }], ['null', null], ['a number', 5]])(
    'counts a held that is %s as none, with its line, and makes a group',
    async (_name, held) => {
      const s = setup({ held, steps: [created('MADEGRP1')] });
      await flush();
      expect(s.lines).toContain('order group: the groups main holds could not be read; counted as none');
      expect(s.createGroup).toHaveBeenCalledTimes(1);
      expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
    },
  );

  it('counts an undefined held as none without the unreadable line, and makes a group', async () => {
    const s = setup({ held: undefined });
    await flush();
    expect(s.lines.some((l) => l.includes('could not be read'))).toBe(false);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('makes a group when held is empty, at GROUP_LIMIT (300)', async () => {
    const s = setup({ held: [] });
    await flush();
    expect(GROUP_LIMIT).toBe(300);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.createGroup).toHaveBeenCalledWith(300);
  });
});

describe('the group keeper: a make', () => {
  it('reports a created group with no replaces; the group is not ordered with until main saves it', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
    expect(s.reports[0]?.replaces).toBeUndefined();
    expect(s.keeper.orderGroupId()).toBeUndefined();
    s.keeper.onSaved('MADEGRP1');
    expect(s.keeper.orderGroupId()).toBe('MADEGRP1');
    expect(s.lines).toContain('order group: a group is made (a limit of 3 contracts); main is to save it');
  });

  it('ignores onSaved with another ID, a non-string, and before the make resolves', async () => {
    const d = deferred();
    const s = setup({ steps: [d] });
    s.keeper.onSaved('MADEGRP1');
    d.resolve(created('MADEGRP1'));
    await flush();
    expect(s.keeper.orderGroupId()).toBeUndefined();
    s.keeper.onSaved('OTHERGRP9');
    s.keeper.onSaved(undefined);
    s.keeper.onSaved(null);
    s.keeper.onSaved(123);
    s.keeper.onSaved({ id: 'MADEGRP1' });
    expect(s.keeper.orderGroupId()).toBeUndefined();
    expect(s.pending()).toHaveLength(1); // the report is still repeated
  });

  it('ignores a second onSaved', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    s.keeper.onSaved('MADEGRP1');
    const linesBefore = s.lines.length;
    s.keeper.onSaved('MADEGRP1');
    expect(s.lines.length).toBe(linesBefore);
    expect(s.keeper.orderGroupId()).toBe('MADEGRP1');
    expect(s.pending()).toEqual([]);
  });

  it('repeats the report every REPORT_AGAIN_MS until saved, and stops after', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    expect(s.reports).toHaveLength(1);
    expect(s.pending()).toHaveLength(1);
    expect(s.pending()[0]?.ms).toBe(REPORT_AGAIN_MS);
    s.fire(s.pending()[0]);
    expect(s.reports).toHaveLength(2);
    expect(s.pending()[0]?.ms).toBe(REPORT_AGAIN_MS);
    s.fire(s.pending()[0]);
    expect(s.reports).toHaveLength(3);
    expect(s.reports.every((r) => r.id === 'MADEGRP1')).toBe(true);
    s.keeper.onSaved('MADEGRP1');
    expect(s.pending()).toEqual([]);
    expect(s.reports).toHaveLength(3);
  });

  it('a stale report timer firing after the save reports nothing', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    const t = s.pending()[0];
    s.keeper.onSaved('MADEGRP1');
    t?.fn();
    expect(s.reports).toHaveLength(1);
    expect(s.pending()).toEqual([]);
  });

  it('a make refused locally sets no timer, and keysChanged makes again', async () => {
    const s = setup({ steps: [refused(0, 'no-trading-key'), created('MADEGRP1')] });
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.pending()).toEqual([]);
    expect(s.reports).toEqual([]);
    expect(s.lines).toContain('order group: none is made (no-trading-key)');
    s.keeper.keysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
  });

  it('keeps waiting for keys across repeated local refusals', async () => {
    const s = setup({ steps: [refused(0, 'no-trading-key'), refused(0, 'synthetic'), created('MADEGRP1')] });
    await flush();
    s.keeper.keysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.pending()).toEqual([]);
    s.keeper.keysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(3);
    expect(s.reports).toHaveLength(1);
  });

  it('keysChanged makes no second make while one is in flight, and none when a group is held', async () => {
    const d = deferred();
    const s = setup({ steps: [d] });
    s.keeper.keysChanged(); // a make in flight
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);

    const held = setup({ held: ['HELDGRP1'] });
    held.keeper.keysChanged();
    await flush();
    expect(held.createGroup).not.toHaveBeenCalled();
  });

  it('keysChanged after a successful make does nothing', async () => {
    const s = setup({ steps: [refused(0, 'no-trading-key'), created('MADEGRP1')] });
    await flush();
    s.keeper.keysChanged();
    await flush();
    s.keeper.keysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a Kalshi 4xx', refused(400, 'invalid_parameters') as Step],
    ['a Kalshi 429', refused(429, 'too_many_requests') as Step],
    ['an unknown outcome', { kind: 'unknown' } as Step],
    ['a rejected call', 'reject' as Step],
    ['a call that throws at once', 'sync-throw' as Step],
  ])('tries again after MAKE_AGAIN_FIRST_MS when %s', async (_name, step) => {
    const s = setup({ steps: [step, created('MADEGRP1')] });
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.pending()).toHaveLength(1);
    expect(s.pending()[0]?.ms).toBe(MAKE_AGAIN_FIRST_MS);
    expect(s.reports).toEqual([]);
    s.fire(s.pending()[0]);
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
  });

  it('doubles the wait up to MAKE_AGAIN_MAX_MS', async () => {
    const s = setup({ steps: Array.from({ length: 8 }, () => refused(500, 'other')) });
    await flush();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      const t = s.pending()[0];
      expect(s.pending()).toHaveLength(1);
      waits.push(t?.ms ?? -1);
      s.fire(t);
      await flush();
    }
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
    expect(MAKE_AGAIN_FIRST_MS).toBe(30_000);
    expect(MAKE_AGAIN_MAX_MS).toBe(600_000);
  });

  it('resets the wait after a success', async () => {
    const s = setup({
      steps: [refused(500, 'other'), { kind: 'unknown' }, created('MADEGRP1'), refused(500, 'other')],
    });
    await flush();
    expect(s.pending()[0]?.ms).toBe(30_000);
    s.fire(s.pending()[0]);
    await flush();
    expect(s.pending()[0]?.ms).toBe(60_000);
    s.fire(s.pending()[0]);
    await flush(); // created
    s.keeper.onSaved('MADEGRP1');
    expect(s.pending()).toEqual([]);
    s.keeper.onUpdate(upd('deleted', 'MADEGRP1')); // the next make is refused again
    await flush();
    expect(s.pending()).toHaveLength(1);
    expect(s.pending()[0]?.ms).toBe(30_000);
  });

  it('does not make a second time while one is in flight', async () => {
    const d = deferred();
    const s = setup({ steps: [d, refused(500, 'other')] });
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    s.keeper.keysChanged();
    s.keeper.onUpdate(upd('deleted', 'ANYGRP1'));
    s.keeper.onOrderRefused('ANYGRP1', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    d.resolve(created('MADEGRP1'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
  });

  it('a retry timer fired twice does not start a second make while one is in flight', async () => {
    const d = deferred();
    const s = setup({ steps: [refused(500, 'other'), d] });
    await flush();
    const t = s.pending()[0];
    s.fire(t);
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    t?.fn();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    d.resolve(created('MADEGRP1'));
    await flush();
    expect(s.reports).toHaveLength(1);
  });
});

describe('the group keeper: a trip', () => {
  it('a feed triggered for the group while not stopping trips it, and tells main again every REPORT_AGAIN_MS until a press is under way', () => {
    const s = setup({ held: ['HELDGRP1'] });
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(s.keeper.orderGroupId()).toBeUndefined();
    expect(s.trips()).toBe(1);
    expect(s.pending()).toHaveLength(1);
    expect(s.pending()[0]?.ms).toBe(REPORT_AGAIN_MS);
    s.fire(s.pending()[0]);
    expect(s.trips()).toBe(2);
    s.fire(s.pending()[0]);
    expect(s.trips()).toBe(3);
    expect(s.keeper.orderGroupId()).toBeUndefined();
    s.stopping.set(true); // main runs a press
    expect(s.pending()).toEqual([]);
    expect(s.trips()).toBe(3);
    expect(s.keeper.orderGroupId()).toBeUndefined(); // still held back until the press ends
  });

  it('a stale trip timer firing once a press is under way tells main nothing', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    const t = s.pending()[0];
    s.stopping.set(true);
    t?.fn();
    expect(s.trips()).toBe(1);
    expect(s.pending()).toEqual([]);
  });

  it('a triggered while stopping is no trip (main\'s own trigger), with its line', () => {
    const s = setup({ held: ['HELDGRP1'], stopping: true });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(s.trips()).toBe(0);
    expect(s.pending()).toEqual([]);
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.lines).toContain("order group: triggered while stopping (the kill switch's trigger)");
  });

  it('a triggered for another group is ignored', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onUpdate(upd('triggered', 'OTHERGRP2'));
    expect(s.trips()).toBe(0);
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.pending()).toEqual([]);
  });

  it('a made group that is not yet saved can trip too', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    s.keeper.onUpdate(upd('triggered', 'MADEGRP1'));
    expect(s.trips()).toBe(1);
    s.keeper.onSaved('MADEGRP1');
    expect(s.keeper.orderGroupId()).toBeUndefined(); // saved, but tripped
  });

  it('an order refused with exceeded_order_group_contracts_limit while not stopping is a trip', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onOrderRefused('HELDGRP1', 'exceeded_order_group_contracts_limit');
    expect(s.trips()).toBe(1);
    expect(s.keeper.orderGroupId()).toBeUndefined();
    expect(s.pending()).toHaveLength(1);
  });

  it('the same refusal while stopping is not a trip', () => {
    const s = setup({ held: ['HELDGRP1'], stopping: true });
    s.keeper.onOrderRefused('HELDGRP1', 'exceeded_order_group_contracts_limit');
    expect(s.trips()).toBe(0);
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.pending()).toEqual([]);
  });

  it('the same refusal for another group is ignored', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onOrderRefused('OTHERGRP2', 'exceeded_order_group_contracts_limit');
    expect(s.trips()).toBe(0);
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
  });

  it('other refusal codes are no trip and do not replace the group', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    for (const code of ['insufficient_balance', 'other', 'market_inactive', 'market_not_found', 'not_found_x', '']) s.keeper.onOrderRefused('HELDGRP1', code);
    await flush();
    expect(s.trips()).toBe(0);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
  });

  it('a second trip source while tripped does not tell main again at once', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    s.keeper.onOrderRefused('HELDGRP1', 'exceeded_order_group_contracts_limit');
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(s.trips()).toBe(1);
    expect(s.pending()).toHaveLength(1);
  });

  it('a press under way then ended ends the trip, with its line, and the group is ordered with again', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    s.stopping.set(true);
    expect(s.keeper.orderGroupId()).toBeUndefined();
    s.stopping.set(false);
    expect(s.lines).toContain('order group: the end of a press ends the trip');
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.pending()).toEqual([]);
    expect(s.trips()).toBe(1);
  });

  it('a new trip after the press ends tells main again', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    s.stopping.set(true);
    s.stopping.set(false);
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(s.trips()).toBe(2);
    expect(s.keeper.orderGroupId()).toBeUndefined();
  });

  it('stopping turning false alone, without a trip, changes nothing', () => {
    const s = setup({ held: ['HELDGRP1'], stopping: true });
    const linesBefore = s.lines.length;
    s.stopping.set(false);
    expect(s.lines.length).toBe(linesBefore);
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.trips()).toBe(0);
    expect(s.pending()).toEqual([]);
  });

  it('stopping turning true alone, without a trip, changes nothing', () => {
    const s = setup({ held: ['HELDGRP1'] });
    const linesBefore = s.lines.length;
    s.stopping.set(true);
    expect(s.lines.length).toBe(linesBefore);
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.trips()).toBe(0);
  });
});

describe('the group keeper: isTripped (step 9e-i, for an immediate close)', () => {
  it('is false at the start, with a group held, with none yet, and while stopping', () => {
    expect(setup({ held: ['HELDGRP1'] }).keeper.isTripped()).toBe(false);
    expect(setup({ held: [] }).keeper.isTripped()).toBe(false);
    expect(setup({ held: ['HELDGRP1'], stopping: true }).keeper.isTripped()).toBe(false);
  });

  it('is true from the feed\'s triggered, and stays true while stopping, until the press\'s end ends the trip', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(s.keeper.isTripped()).toBe(true);
    s.stopping.set(true);
    expect(s.keeper.isTripped()).toBe(true);
    s.stopping.set(false);
    expect(s.keeper.isTripped()).toBe(false);
  });

  it('is true from an order refused with exceeded_order_group_contracts_limit', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onOrderRefused('HELDGRP1', 'exceeded_order_group_contracts_limit');
    expect(s.keeper.isTripped()).toBe(true);
  });

  it('is true for a made group that is not yet saved, and with the group saved after', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    expect(s.keeper.isTripped()).toBe(false);
    s.keeper.onUpdate(upd('triggered', 'MADEGRP1'));
    expect(s.keeper.isTripped()).toBe(true);
    s.keeper.onSaved('MADEGRP1');
    expect(s.keeper.isTripped()).toBe(true);
  });

  it('is not made true by a triggered while stopping (the kill switch\'s own), another group\'s, or other refusal codes', () => {
    const s = setup({ held: ['HELDGRP1'], stopping: true });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    s.keeper.onOrderRefused('HELDGRP1', 'exceeded_order_group_contracts_limit');
    expect(s.keeper.isTripped()).toBe(false);
    const t = setup({ held: ['HELDGRP1'] });
    t.keeper.onUpdate(upd('triggered', 'OTHERGRP2'));
    t.keeper.onOrderRefused('OTHERGRP2', 'exceeded_order_group_contracts_limit');
    for (const code of ['insufficient_balance', 'order_group_not_found_x', '']) t.keeper.onOrderRefused('HELDGRP1', code);
    expect(t.keeper.isTripped()).toBe(false);
  });

  it('stays true when the tripped group is then replaced (only the press\'s end ends it), and a group gone alone is no trip', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    s.keeper.onUpdate(upd('deleted', 'HELDGRP1'));
    await flush();
    expect(s.keeper.orderGroupId()).toBeUndefined();
    expect(s.keeper.isTripped()).toBe(true);
    const t = setup({ held: ['HELDGRP1'] });
    t.keeper.onUpdate(upd('deleted', 'HELDGRP1'));
    await flush();
    expect(t.keeper.isTripped()).toBe(false);
  });
});

describe('the group keeper: the group gone', () => {
  it('a feed deleted for a saved group makes another and reports it as replacing the old one', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2')] });
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1'));
    expect(s.keeper.orderGroupId()).toBeUndefined(); // while being replaced
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.createGroup).toHaveBeenCalledWith(300);
    await flush();
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    expect(s.keeper.orderGroupId()).toBeUndefined(); // not until saved
    s.keeper.onSaved('NEWGRP2');
    expect(s.keeper.orderGroupId()).toBe('NEWGRP2');
  });

  it('order_group_not_found does the same', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2')] });
    s.keeper.onOrderRefused('OLDGRP1', 'order_group_not_found');
    expect(s.keeper.orderGroupId()).toBeUndefined();
    await flush();
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
  });

  it('repeats the report with the same replaces until saved, then clears replaces', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2'), created('NEWGRP3'), created('NEWGRP4')] });
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1'));
    await flush();
    s.fire(s.pending()[0]);
    expect(s.reports).toEqual([
      { id: 'NEWGRP2', replaces: ['OLDGRP1'] },
      { id: 'NEWGRP2', replaces: ['OLDGRP1'] },
    ]);
    s.keeper.onSaved('NEWGRP2'); // clears replaces
    expect(s.pending()).toEqual([]);
    // NEWGRP2 is deleted and NEWGRP3 made; it replaces NEWGRP2 only
    s.keeper.onUpdate(upd('deleted', 'NEWGRP2'));
    await flush();
    expect(s.reports[2]).toEqual({ id: 'NEWGRP3', replaces: ['NEWGRP2'] });
    // NEWGRP3 is never saved and is deleted: NEWGRP4 replaces both, since main may have saved either
    s.keeper.onUpdate(upd('deleted', 'NEWGRP3'));
    await flush();
    expect(s.reports[3]).toEqual({ id: 'NEWGRP4', replaces: ['NEWGRP2', 'NEWGRP3'] });
  });

  it('once the new group is saved, its report stops (its replaces is no longer sent)', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2')] });
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1'));
    await flush();
    const t = s.pending()[0];
    s.keeper.onSaved('NEWGRP2');
    t?.fn(); // stale
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    expect(s.pending()).toEqual([]);
  });

  it('a deleted group that was never saved is in the new one\'s replaces too, since main may have saved it', async () => {
    const s = setup({ steps: [created('MADEGRP1'), created('MADEGRP2')] });
    await flush();
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
    s.keeper.onUpdate(upd('deleted', 'MADEGRP1'));
    await flush();
    expect(s.reports).toHaveLength(2);
    expect(s.reports[1]).toEqual({ id: 'MADEGRP2', replaces: ['MADEGRP1'] });
    expect(s.pending()).toHaveLength(1); // only the new group's report timer
  });

  it('a deleted group that was never saved: the new one replaces it and the old saved group', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2'), created('NEWGRP3')] });
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1'));
    await flush();
    s.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found');
    await flush();
    expect(s.reports.at(-1)).toEqual({ id: 'NEWGRP3', replaces: ['OLDGRP1', 'NEWGRP2'] });
  });

  it('the race: G2 reported, deleted before main\'s save, G3 reported with G1 and G2; the save of G3 clears the list', async () => {
    const s = setup({ held: ['GRPONE1'], steps: [created('GRPTWO2'), created('GRPTHREE3'), created('GRPFOUR4')] });
    s.keeper.onUpdate(upd('deleted', 'GRPONE1'));
    await flush();
    expect(s.reports.at(-1)).toEqual({ id: 'GRPTWO2', replaces: ['GRPONE1'] });
    s.keeper.onUpdate(upd('deleted', 'GRPTWO2')); // before main's `order-group-saved` for it
    await flush();
    expect(s.reports.at(-1)).toEqual({ id: 'GRPTHREE3', replaces: ['GRPONE1', 'GRPTWO2'] });
    s.keeper.onSaved('GRPTWO2'); // a late save of a group no longer current: ignored
    expect(s.keeper.orderGroupId()).toBeUndefined();
    s.keeper.onSaved('GRPTHREE3');
    expect(s.keeper.orderGroupId()).toBe('GRPTHREE3');
    s.keeper.onUpdate(upd('deleted', 'GRPTHREE3'));
    await flush();
    expect(s.reports.at(-1)).toEqual({ id: 'GRPFOUR4', replaces: ['GRPTHREE3'] });
  });

  it('a group is in the list once, however often it is replaced', async () => {
    const s = setup({ held: ['GRPONE1'], steps: [refused(500, 'other'), created('GRPTWO2')] });
    s.keeper.onUpdate(upd('deleted', 'GRPONE1'));
    s.keeper.onUpdate(upd('deleted', 'GRPONE1')); // the group is gone already: ignored
    s.keeper.onOrderRefused('GRPONE1', 'order_group_not_found');
    await flush();
    s.fire(s.pending()[0]);
    await flush();
    expect(s.reports).toEqual([{ id: 'GRPTWO2', replaces: ['GRPONE1'] }]);
  });

  it('the list holds the newest REPLACES_MAX groups', async () => {
    const total = REPLACES_MAX + 5;
    const ids = Array.from({ length: total + 1 }, (_v, i) => `GRP${String(i).padStart(3, '0')}`);
    const s = setup({ held: [ids[0]], steps: ids.slice(1).map((g) => created(g)) });
    for (let i = 0; i < total; i++) {
      s.keeper.onUpdate(upd('deleted', ids[i] as string)); // never saved
      await flush();
    }
    const last = s.reports.at(-1);
    expect(last?.id).toBe(ids[total]);
    expect(last?.replaces).toHaveLength(REPLACES_MAX);
    expect(last?.replaces).toEqual(ids.slice(total - REPLACES_MAX, total));
  });

  it('keeps replaces through a refused make that is tried again', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [refused(500, 'other'), created('NEWGRP2')] });
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1'));
    await flush();
    expect(s.reports).toEqual([]);
    expect(s.keeper.orderGroupId()).toBeUndefined();
    s.fire(s.pending()[0]);
    await flush();
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
  });

  it('a deleted or not-found for another group is ignored', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onUpdate(upd('deleted', 'OTHERGRP2'));
    s.keeper.onOrderRefused('OTHERGRP2', 'order_group_not_found');
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
  });

  it('a deleted while a make is in flight (no group yet) is ignored', async () => {
    const d = deferred();
    const s = setup({ steps: [d] });
    s.keeper.onUpdate(upd('deleted', 'MADEGRP1'));
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    d.resolve(created('MADEGRP1'));
    await flush();
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
  });

  it('reset, created and limit_updated do nothing', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    for (const type of ['reset', 'created', 'limit_updated'] as const) s.keeper.onUpdate(upd(type, 'HELDGRP1'));
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.trips()).toBe(0);
    expect(s.pending()).toEqual([]);
    expect(s.reports).toEqual([]);
  });

  it('the group gone while tripped: the new group is not ordered with until saved and the trip is over', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2')] });
    s.keeper.onUpdate(upd('triggered', 'OLDGRP1'));
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1'));
    await flush();
    s.keeper.onSaved('NEWGRP2');
    expect(s.keeper.orderGroupId()).toBeUndefined(); // the trip stays until a press has run and ended
    s.stopping.set(true);
    s.stopping.set(false);
    expect(s.keeper.orderGroupId()).toBe('NEWGRP2');
  });
});

describe('the group keeper: an order\'s order_group_not_found replaces the group at most once a minute (KaDesk\'s decision 53 point 2)', () => {
  const KEPT_LINE = 'order group: an order was refused order_group_not_found or not_found again within a minute; the group is kept (an order on another exchange index?)';

  /** A held group, replaced by an order's refusal at the clock's start, the new one saved. */
  async function afterFirstOrderReplace(extra: Step[] = []) {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2'), ...extra] });
    s.keeper.onOrderRefused('OLDGRP1', 'order_group_not_found');
    await flush();
    s.keeper.onSaved('NEWGRP2');
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.keeper.orderGroupId()).toBe('NEWGRP2');
    return s;
  }

  it('the window is a minute', () => {
    expect(ORDER_REFUSAL_REPLACE_MIN_MS).toBe(60_000);
  });

  it('a second refusal within the minute keeps the group, makes no new one, and logs the fixed line (no ID)', async () => {
    const s = await afterFirstOrderReplace([created('NEWGRP3')]);
    s.clock.t += 10_000;
    s.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.keeper.orderGroupId()).toBe('NEWGRP2');
    expect(s.lines.filter((l) => l === KEPT_LINE)).toHaveLength(1);
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    expect(s.pending()).toEqual([]);
    expect(KEPT_LINE).not.toMatch(/GRP/);
  });

  it('a kept refusal does not move the window: at 59_999 ms after the replace the group is kept, at 60_000 it is replaced', async () => {
    const s = await afterFirstOrderReplace([created('NEWGRP3')]);
    s.clock.t += 30_000;
    s.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found'); // kept
    s.clock.t += 29_999; // 59_999 after the replace
    s.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found'); // kept
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.lines.filter((l) => l === KEPT_LINE)).toHaveLength(2);
    s.clock.t += 1; // 60_000 after the replace
    s.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found');
    expect(s.keeper.orderGroupId()).toBeUndefined();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports.at(-1)).toEqual({ id: 'NEWGRP3', replaces: ['NEWGRP2'] });
    expect(s.lines.filter((l) => l === KEPT_LINE)).toHaveLength(2);
  });

  it('a refusal after the minute replaces, and the minute starts over from that replace', async () => {
    const s = await afterFirstOrderReplace([created('NEWGRP3'), created('NEWGRP4')]);
    s.clock.t += ORDER_REFUSAL_REPLACE_MIN_MS + 5_000;
    s.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.lines).not.toContain(KEPT_LINE);
    s.keeper.onSaved('NEWGRP3');
    s.clock.t += 1_000;
    s.keeper.onOrderRefused('NEWGRP3', 'order_group_not_found'); // within a minute of the second replace
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.keeper.orderGroupId()).toBe('NEWGRP3');
    expect(s.lines.filter((l) => l === KEPT_LINE)).toHaveLength(1);
    s.clock.t += ORDER_REFUSAL_REPLACE_MIN_MS;
    s.keeper.onOrderRefused('NEWGRP3', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(3);
  });

  it('a clock set back after an order-driven replace lets the next refusal replace, and the window starts again from it', async () => {
    const s = await afterFirstOrderReplace([created('NEWGRP3'), created('NEWGRP4')]);
    s.clock.t -= 5 * 60_000; // the clock steps back five minutes
    s.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.lines).not.toContain(KEPT_LINE);
    s.keeper.onSaved('NEWGRP3');
    s.clock.t += ORDER_REFUSAL_REPLACE_MIN_MS - 1; // within a minute of the replace made after the step back
    s.keeper.onOrderRefused('NEWGRP3', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.keeper.orderGroupId()).toBe('NEWGRP3');
    expect(s.lines.filter((l) => l === KEPT_LINE)).toHaveLength(1);
    s.clock.t += 1; // a minute after it
    s.keeper.onOrderRefused('NEWGRP3', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(3);
  });

  it('the first order refusal replaces at once, whatever the clock reads (also 0)', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2')] });
    s.clock.t = 0;
    s.keeper.onOrderRefused('OLDGRP1', 'order_group_not_found');
    await flush();
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    expect(s.lines).not.toContain(KEPT_LINE);
    s.keeper.onSaved('NEWGRP2');
    s.clock.t = 1_000; // a replace at 0 still starts the window
    s.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.lines).toContain(KEPT_LINE);
  });

  it('the feed\'s deleted still replaces at once, also within the minute of an order refusal, and does not move the window', async () => {
    const s = await afterFirstOrderReplace([created('NEWGRP3')]);
    s.clock.t += 1_000;
    s.keeper.onUpdate(upd('deleted', 'NEWGRP2'));
    expect(s.keeper.orderGroupId()).toBeUndefined();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports.at(-1)).toEqual({ id: 'NEWGRP3', replaces: ['NEWGRP2'] });
    s.keeper.onSaved('NEWGRP3');
    s.clock.t += 1_000;
    s.keeper.onOrderRefused('NEWGRP3', 'order_group_not_found'); // 2 s after the order-driven replace: kept
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.lines.filter((l) => l === KEPT_LINE)).toHaveLength(1);
    s.keeper.onUpdate(upd('deleted', 'NEWGRP3')); // still at once
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(3);
  });

  it('the feed\'s deleted does not start the window: an order refusal right after it replaces', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2'), created('NEWGRP3')] });
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1'));
    await flush();
    s.keeper.onSaved('NEWGRP2');
    s.clock.t += 1_000;
    s.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports.at(-1)).toEqual({ id: 'NEWGRP3', replaces: ['NEWGRP2'] }); // NEWGRP2's save cleared the list
  });

  it('the start\'s check still replaces at once and does not start the window: an order refusal right after it replaces', async () => {
    const s = setup({ held: ['OLDGRP1'], reads: [notFound('order_group_not_found')], steps: [created('NEWGRP2'), created('NEWGRP3')] });
    await flush();
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    s.keeper.onSaved('NEWGRP2');
    s.clock.t += 1_000;
    s.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.lines).not.toContain(KEPT_LINE);
  });

  it('a refusal for another group ID does nothing, and does not start the window', async () => {
    const s = setup({ held: ['HELDGRP1'], steps: [created('NEWGRP2')] });
    s.keeper.onOrderRefused('OTHERGRP2', 'order_group_not_found');
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.lines).not.toContain(KEPT_LINE);
    s.keeper.onOrderRefused('HELDGRP1', 'order_group_not_found'); // the first for this group: replaces
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('other refusal codes do not start the window', async () => {
    const s = setup({ held: ['HELDGRP1'], steps: [created('NEWGRP2')] });
    s.keeper.onOrderRefused('HELDGRP1', 'insufficient_balance');
    s.keeper.onOrderRefused('HELDGRP1', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.lines).not.toContain(KEPT_LINE);
  });

  it('a refusal for the group that is not found while the replacing make is in flight is ignored and does not log the kept line', async () => {
    const d = deferred();
    const s = setup({ held: ['OLDGRP1'], steps: [d] });
    s.keeper.onOrderRefused('OLDGRP1', 'order_group_not_found');
    s.keeper.onOrderRefused('OLDGRP1', 'order_group_not_found'); // no group now: ignored, as before
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.lines).not.toContain(KEPT_LINE);
    d.resolve(created('NEWGRP2'));
    await flush();
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
  });

  it('an order\'s not_found replaces the group (a group of another account), and a second within the minute keeps it', async () => {
    const s = setup({ held: ['OLDGRP1'], reads: [ok('OLDGRP1'), notFound('not_found'), notFound('not_found')], steps: [created('NEWGRP2'), created('NEWGRP3')] });
    await flush(); // the start's check
    s.keeper.onOrderRefused('OLDGRP1', 'not_found');
    expect(s.keeper.orderGroupId()).toBe('OLDGRP1'); // kept until the confirming read answers
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    s.keeper.onSaved('NEWGRP2');
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    s.clock.t += 10_000;
    s.keeper.onOrderRefused('NEWGRP2', 'not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.getGroup).toHaveBeenCalledTimes(2); // no read inside the window
    expect(s.keeper.orderGroupId()).toBe('NEWGRP2');
    expect(s.lines.filter((l) => l === KEPT_LINE)).toHaveLength(1);
    s.clock.t += ORDER_REFUSAL_REPLACE_MIN_MS; // a minute after the replace
    s.keeper.onOrderRefused('NEWGRP2', 'not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(3);
    expect(s.createGroup).toHaveBeenCalledTimes(2);
  });

  it('the two codes share one window, in either order', async () => {
    const a = await afterFirstOrderReplace([created('NEWGRP3')]); // replaced by order_group_not_found
    a.clock.t += 10_000;
    a.keeper.onOrderRefused('NEWGRP2', 'not_found');
    await flush();
    expect(a.createGroup).toHaveBeenCalledTimes(1);
    expect(a.lines.filter((l) => l === KEPT_LINE)).toHaveLength(1);

    const b = setup({ held: ['OLDGRP1'], reads: [ok('OLDGRP1'), notFound('not_found')], steps: [created('NEWGRP2'), created('NEWGRP3')] });
    await flush(); // the start's check
    b.keeper.onOrderRefused('OLDGRP1', 'not_found'); // replaced by not_found, confirmed by a read
    await flush();
    b.keeper.onSaved('NEWGRP2');
    b.clock.t += 10_000;
    b.keeper.onOrderRefused('NEWGRP2', 'order_group_not_found');
    await flush();
    expect(b.createGroup).toHaveBeenCalledTimes(1);
    expect(b.keeper.orderGroupId()).toBe('NEWGRP2');
    expect(b.lines.filter((l) => l === KEPT_LINE)).toHaveLength(1);
  });

  it('an order\'s not_found for another group ID does nothing, and does not start the window', async () => {
    const s = setup({ held: ['HELDGRP1'], reads: [ok('HELDGRP1'), notFound('not_found')], steps: [created('NEWGRP2')] });
    await flush(); // the start's check
    s.keeper.onOrderRefused('OTHERGRP2', 'not_found');
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.getGroup).toHaveBeenCalledTimes(1); // no read for another group's refusal
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.lines).not.toContain(KEPT_LINE);
  });
});

describe('the group keeper: an order\'s not_found is confirmed by a read before it replaces the group', () => {
  const CONFIRM_KEPT = 'order group: an order was refused not_found, but the group was not found gone; the group is kept';
  const SKIPPED = 'order group: an order was refused not_found; the group is kept (no check while it is tripped or another check runs)';
  /** A held group whose start check has answered ok; `reads` follow the start's. */
  async function held(reads: ReadStep[], steps: Step[] = [created('NEWGRP2'), created('NEWGRP3')]) {
    const s = setup({ held: ['HELDGRP1'], reads: [ok('HELDGRP1'), ...reads], steps });
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    return s;
  }

  it('a confirming read that finds the group keeps it: no make, a fixed line, and the window is not consumed', async () => {
    const s = await held([ok('HELDGRP1'), notFound('not_found')]);
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.getGroup).toHaveBeenLastCalledWith('HELDGRP1');
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.lines).toContain(CONFIRM_KEPT);
    expect(s.reports).toEqual([]);
    s.clock.t += 1_000; // a kept group started no window: the next not_found is confirmed again
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(3);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['HELDGRP1'] }]);
  });

  it.each(['not_found', 'order_group_not_found'])('a confirming read that answers not-found (%s) replaces the group, and starts the window', async (code) => {
    const s = await held([notFound(code)]);
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['HELDGRP1'] }]);
    s.keeper.onSaved('NEWGRP2');
    s.clock.t += 10_000;
    s.keeper.onOrderRefused('NEWGRP2', 'not_found'); // inside the window: kept with no read
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it.each<[string, ReadStep]>([
    ['a read that failed', failed('other')],
    ['a read with no read key', failed('no-read-key')],
    ['a read that threw', 'reject'],
    ['a not-found of another kind', notFound('market_not_found')],
  ])('%s keeps the group', async (_name, read) => {
    const s = await held([read]);
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.lines).toContain(CONFIRM_KEPT);
  });

  it('order_group_not_found still replaces at once, with no read', async () => {
    const s = await held([]);
    s.keeper.onOrderRefused('HELDGRP1', 'order_group_not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['HELDGRP1'] }]);
  });

  it('a not_found inside the window is kept with no read, after a confirmation that replaced', async () => {
    const s = await held([notFound('not_found')]);
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    s.keeper.onSaved('NEWGRP2');
    s.clock.t += ORDER_REFUSAL_REPLACE_MIN_MS - 1;
    s.keeper.onOrderRefused('NEWGRP2', 'not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.lines).toContain('order group: an order was refused order_group_not_found or not_found again within a minute; the group is kept (an order on another exchange index?)');
  });

  it('a second not_found while the confirming read runs makes no second read', async () => {
    const d = deferred<GroupRead>();
    const s = await held([d]);
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.lines).toContain(SKIPPED);
    d.resolve(notFound('not_found'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('a not_found while the start\'s check runs makes no read; the check decides', async () => {
    const d = deferred<GroupRead>();
    const s = setup({ held: ['HELDGRP1'], reads: [d], steps: [created('NEWGRP2')] });
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.lines).toContain(SKIPPED);
    d.resolve(notFound('not_found'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('no read while the group is tripped, and no replace: the group stays held back', async () => {
    const s = await held([notFound('not_found')]);
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(s.keeper.isTripped()).toBe(true);
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.lines).toContain(SKIPPED);
  });

  it('a trip while the confirming read runs: its not-found answer is of no use', async () => {
    const d = deferred<GroupRead>();
    const s = await held([d]);
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    d.resolve(notFound('not_found'));
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.isTripped()).toBe(true);
  });

  it('stopping while the confirming read runs: its answer makes no group and no line', async () => {
    const d = deferred<GroupRead>();
    const s = await held([d]);
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    const before = s.lines.length;
    s.keeper.stop();
    d.resolve(notFound('not_found'));
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.lines.length).toBe(before);
  });

  it('the group replaced while the confirming read runs (the feed says deleted): the answer is of no use, and one group is made', async () => {
    const d = deferred<GroupRead>();
    const s = await held([d]);
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    s.keeper.onUpdate(upd('deleted', 'HELDGRP1'));
    await flush(); // the new group is made
    expect(s.keeper.orderGroupId()).toBeUndefined(); // made, not yet saved
    d.resolve(notFound('not_found')); // the answer is of the old group: the new one is not replaced by it
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['HELDGRP1'] }]);
    s.keeper.onSaved('NEWGRP2');
    expect(s.keeper.orderGroupId()).toBe('NEWGRP2');
  });

  it('a check that waits for the read key and was skipped while the confirming read ran is run after it', async () => {
    const d = deferred<GroupRead>();
    const s = setup({ held: ['HELDGRP1'], reads: [failed('no-read-key'), d, ok('HELDGRP1')] });
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1); // the start's check waits for the read key
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    s.keeper.keysChanged(); // the read key arrives while the confirming read runs: its check is skipped
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    d.resolve(ok('HELDGRP1'));
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(3); // the held group's check runs now
    expect(s.createGroup).not.toHaveBeenCalled();
  });

  it('a confirming read\'s line holds no group ID', async () => {
    const s = setup({ held: ['SECRETGRPheld'], reads: [ok('SECRETGRPheld'), ok('SECRETGRPheld')] });
    await flush();
    s.keeper.onOrderRefused('SECRETGRPheld', 'not_found');
    await flush();
    expect(s.lines).toContain(CONFIRM_KEPT);
    for (const line of s.lines) expect(line).not.toContain('SECRETGRP');
  });
});

describe('the group keeper: a group made while the keys changed is checked', () => {
  it('a make that ends created after a key change during it checks the new group once, and keeps it when Kalshi has it', async () => {
    const d = deferred();
    const s = setup({ steps: [d] });
    s.keeper.keysChanged();
    d.resolve(created('MADEGRP1'));
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    expect(s.getGroup).toHaveBeenCalledWith('MADEGRP1');
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
    expect(s.lines).toContain('order group: Kalshi still has the group main holds');
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    s.keeper.keysChanged(); // checked once only
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('a new group Kalshi does not find in the trading account is replaced, reporting both in replaces', async () => {
    const d = deferred();
    const s = setup({ steps: [d, created('MADEGRP2')], reads: [notFound('not_found')] });
    s.keeper.keysChanged();
    d.resolve(created('MADEGRP1'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports.at(-1)).toEqual({ id: 'MADEGRP2', replaces: ['MADEGRP1'] });
    expect(s.lines).toContain('order group: the group main holds is not in the trading account; another is made');
    expect(s.getGroup).toHaveBeenCalledTimes(1); // the replacement made with no key change is not checked
  });

  it('a make that ends created with no key change during it is not checked', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    expect(s.getGroup).not.toHaveBeenCalled();
  });

  it('a check that waits for the read key is tried again at the next key change', async () => {
    const d = deferred();
    const s = setup({ steps: [d], reads: [failed('no-read-key'), ok('MADEGRP1')] });
    s.keeper.keysChanged();
    d.resolve(created('MADEGRP1'));
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
  });
});

describe('the group keeper: stop()', () => {
  it('clears the report timer and reports nothing more, even if a stale timer fires', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    const t = s.pending()[0];
    s.keeper.stop();
    expect(s.pending()).toEqual([]);
    t?.fn();
    expect(s.reports).toHaveLength(1);
    expect(s.pending()).toEqual([]);
  });

  it('clears the make-again timer and makes no more', async () => {
    const s = setup({ steps: [refused(500, 'other')] });
    await flush();
    const t = s.pending()[0];
    s.keeper.stop();
    expect(s.pending()).toEqual([]);
    t?.fn();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('clears the trip timer and tells main nothing more', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    const t = s.pending()[0];
    s.keeper.stop();
    expect(s.pending()).toEqual([]);
    t?.fn();
    expect(s.trips()).toBe(1);
  });

  it('a make that resolves after stop changes nothing', async () => {
    const d = deferred();
    const s = setup({ steps: [d] });
    s.keeper.stop();
    d.resolve(created('MADEGRP1'));
    await flush();
    expect(s.reports).toEqual([]);
    expect(s.pending()).toEqual([]);
    expect(s.keeper.orderGroupId()).toBeUndefined();
    s.keeper.onSaved('MADEGRP1');
    expect(s.keeper.orderGroupId()).toBeUndefined();
  });

  it('a make refused after stop sets no timer', async () => {
    const d = deferred();
    const s = setup({ steps: [d] });
    s.keeper.stop();
    d.resolve(refused(500, 'other'));
    await flush();
    expect(s.pending()).toEqual([]);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('after stop nothing more happens: updates, refusals, keys, a press', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.stop();
    expect(s.keeper.orderGroupId()).toBeUndefined();
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    s.keeper.onUpdate(upd('deleted', 'HELDGRP1'));
    s.keeper.onOrderRefused('HELDGRP1', 'exceeded_order_group_contracts_limit');
    s.keeper.onOrderRefused('HELDGRP1', 'order_group_not_found');
    s.keeper.keysChanged();
    s.stopping.set(true);
    s.stopping.set(false);
    await flush();
    expect(s.trips()).toBe(0);
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([]);
    expect(s.pending()).toEqual([]);
  });

  it('stop after a local refusal: keysChanged makes nothing', async () => {
    const s = setup({ steps: [refused(0, 'no-trading-key')] });
    await flush();
    s.keeper.stop();
    s.keeper.keysChanged();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('can be called twice', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.stop();
    expect(() => s.keeper.stop()).not.toThrow();
  });
});

describe('the group keeper: robustness', () => {
  it('a throwing log harms nothing', async () => {
    const s = setup({ held: ['bad id!'], throwLog: true, steps: [created('MADEGRP1')] });
    await flush();
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
    s.keeper.onSaved('MADEGRP1');
    expect(s.keeper.orderGroupId()).toBe('MADEGRP1');
    s.keeper.onUpdate(upd('triggered', 'MADEGRP1'));
    expect(s.trips()).toBe(1);
    s.stopping.set(true);
    s.stopping.set(false);
    expect(s.keeper.orderGroupId()).toBe('MADEGRP1');
    expect(() => s.keeper.stop()).not.toThrow();
  });

  it('a throwing report harms nothing and the report is still repeated', async () => {
    const s = setup({ throwReport: true, steps: [created('MADEGRP1')] });
    await flush();
    expect(s.reports).toHaveLength(1);
    expect(s.lines).toContain('order group: the group could not be reported to main');
    expect(s.pending()).toHaveLength(1);
    s.fire(s.pending()[0]);
    expect(s.reports).toHaveLength(2);
    s.keeper.onSaved('MADEGRP1');
    expect(s.keeper.orderGroupId()).toBe('MADEGRP1');
  });

  it('a throwing tripped harms nothing and the trip is still repeated', () => {
    const s = setup({ held: ['HELDGRP1'], throwTripped: true });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(s.trips()).toBe(1);
    expect(s.lines).toContain('order group: the trip could not be told to main');
    expect(s.keeper.orderGroupId()).toBeUndefined();
    expect(s.pending()).toHaveLength(1);
    s.fire(s.pending()[0]);
    expect(s.trips()).toBe(2);
  });

  it('a throwing setTimer harms nothing', async () => {
    const s = setup({ throwSetTimer: true, steps: [created('MADEGRP1')] });
    await flush();
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
    expect(s.lines).toContain('order group: a timer could not be set');
    s.keeper.onSaved('MADEGRP1');
    expect(s.keeper.orderGroupId()).toBe('MADEGRP1');
    s.keeper.onUpdate(upd('triggered', 'MADEGRP1'));
    expect(s.trips()).toBe(1); // told once; the repeat could not be scheduled
    expect(() => s.keeper.stop()).not.toThrow();
  });

  it('a throwing setTimer after a refused make: no crash and no retry scheduled', async () => {
    const s = setup({ throwSetTimer: true, steps: [refused(500, 'other')] });
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.lines).toContain('order group: a timer could not be set');
    expect(() => s.keeper.keysChanged()).not.toThrow();
  });

  it('a throwing clearTimer harms nothing', async () => {
    const s = setup({ throwClearTimer: true, steps: [created('MADEGRP1')] });
    await flush();
    expect(() => s.keeper.onSaved('MADEGRP1')).not.toThrow();
    expect(s.keeper.orderGroupId()).toBe('MADEGRP1');
    expect(() => s.keeper.stop()).not.toThrow();
  });

  it('a throwing stopping.onChange harms nothing; the keeper still trips and reads stopping', () => {
    const state = createStoppingState(false);
    const view: StoppingView = {
      isStopping: () => state.isStopping(),
      onChange: () => {
        throw new Error('onChange boom');
      },
    };
    const s = setup({ held: ['HELDGRP1'], stoppingOverride: view });
    expect(s.lines).toContain('order group: the stopping state could not be followed');
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(s.trips()).toBe(1);
    expect(() => s.keeper.stop()).not.toThrow();
  });

  it('a throwing unlisten at stop harms nothing', () => {
    const view: StoppingView = { isStopping: () => false, onChange: () => () => { throw new Error('unlisten boom'); } };
    const s = setup({ held: ['HELDGRP1'], stoppingOverride: view });
    expect(() => s.keeper.stop()).not.toThrow();
  });

  it('a null or odd update or refusal does not throw', () => {
    const s = setup({ held: ['HELDGRP1'] });
    expect(() => s.keeper.onUpdate(null as never)).not.toThrow();
    expect(() => s.keeper.onUpdate(undefined as never)).not.toThrow();
    expect(() => s.keeper.onUpdate({} as never)).not.toThrow();
    expect(() => s.keeper.onUpdate({ eventType: 'bogus', orderGroupId: 'HELDGRP1' } as never)).not.toThrow();
    expect(() => s.keeper.onOrderRefused(undefined as never, undefined as never)).not.toThrow();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.trips()).toBe(0);
  });

  it('no log line ever contains a group ID', async () => {
    const s = setup({
      held: ['bad id with SECRETGRPbad', 'SECRETGRPheld'],
      steps: [created('SECRETGRPmade1'), refused(500, 'other'), created('SECRETGRPmade2'), created('SECRETGRPmade3')],
    });
    // the held group is deleted and made1 reported and saved; it trips twice, once while stopping; it is not found; a make is refused, then made
    s.keeper.onUpdate(upd('deleted', 'SECRETGRPheld'));
    await flush();
    s.fire(s.pending()[0]); // a repeated report
    s.keeper.onSaved('SECRETGRPmade1');
    s.keeper.onUpdate(upd('triggered', 'SECRETGRPmade1'));
    s.keeper.onUpdate(upd('triggered', 'SECRETGRPmade1'));
    s.stopping.set(true);
    s.keeper.onUpdate(upd('triggered', 'SECRETGRPmade1')); // while stopping
    s.stopping.set(false);
    expect(s.keeper.orderGroupId()).toBe('SECRETGRPmade1');
    s.keeper.onOrderRefused('SECRETGRPmade1', 'exceeded_order_group_contracts_limit');
    s.stopping.set(true);
    s.stopping.set(false);
    s.keeper.onOrderRefused('SECRETGRPmade1', 'order_group_not_found');
    await flush(); // the make is refused
    s.fire(s.pending()[0]);
    await flush(); // made2
    s.keeper.onSaved('SECRETGRPmade2');
    s.keeper.onUpdate(upd('deleted', 'SECRETGRPmade2'));
    await flush(); // made3
    s.keeper.onSaved('SECRETGRPmade3');
    s.keeper.stop();
    expect(s.keeper.orderGroupId()).toBeUndefined();
    expect(s.reports.map((r) => r.id)).toEqual(['SECRETGRPmade1', 'SECRETGRPmade1', 'SECRETGRPmade2', 'SECRETGRPmade3']);
    expect(s.lines.length).toBeGreaterThan(8);
    for (const line of s.lines) {
      expect(line).not.toContain('SECRETGRP');
      expect(line).not.toContain('bad id');
    }
  });

  it('a refusal\'s line carries the status and code, and a local refusal its code', async () => {
    const s = setup({ steps: [refused(404, 'order_group_not_found'), refused(0, 'no-trading-key')] });
    await flush();
    s.fire(s.pending()[0]);
    await flush();
    expect(s.lines.some((l) => l.includes('404 order_group_not_found'))).toBe(true);
    expect(s.lines.some((l) => l.includes('no-trading-key'))).toBe(true);
  });
});

describe('the group keeper: the check of a held group', () => {
  it('asks Kalshi about the newest held group at the start, and an ok read leaves it in use', async () => {
    const s = setup({ held: ['OLDGRP1', 'HELDGRP2'] });
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    expect(s.getGroup).toHaveBeenCalledWith('HELDGRP2');
    expect(s.keeper.orderGroupId()).toBe('HELDGRP2'); // usable while the check runs
    await flush();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP2');
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([]);
    expect(s.lines).toContain('order group: Kalshi still has the group main holds');
  });

  it('the group stays usable while a slow check is in flight', async () => {
    const d = deferred<GroupRead>();
    const s = setup({ held: ['HELDGRP1'], reads: [d] });
    await flush();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    d.resolve(ok('HELDGRP1'));
    await flush();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
  });

  it('not-found with order_group_not_found replaces the group, reporting it in replaces', async () => {
    const s = setup({ held: ['OLDGRP1'], reads: [notFound('order_group_not_found')], steps: [created('NEWGRP2')] });
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    expect(s.keeper.orderGroupId()).toBeUndefined(); // not until saved
    expect(s.lines).toContain('order group: Kalshi no longer has the group; another is made');
    s.keeper.onSaved('NEWGRP2');
    expect(s.keeper.orderGroupId()).toBe('NEWGRP2');
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('not-found with the plain not_found replaces the group too: the reads name the trading account, where a group of another account is not usable', async () => {
    const s = setup({ held: ['OLDGRP1'], reads: [notFound('not_found')], steps: [created('NEWGRP2')] });
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    expect(s.keeper.orderGroupId()).toBeUndefined(); // not until saved
    expect(s.lines).toContain('order group: the group main holds is not in the trading account; another is made');
    s.keeper.onSaved('NEWGRP2');
    expect(s.keeper.orderGroupId()).toBe('NEWGRP2');
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('a start check\'s not_found replaces at once and does not start the order-refusal window', async () => {
    const s = setup({ held: ['OLDGRP1'], reads: [notFound('not_found'), notFound('not_found')], steps: [created('NEWGRP2'), created('NEWGRP3')] });
    await flush();
    s.keeper.onSaved('NEWGRP2');
    s.clock.t += 1_000;
    s.keeper.onOrderRefused('NEWGRP2', 'not_found'); // the window is not running: confirmed by the second read, and replaced
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.createGroup).toHaveBeenCalledTimes(2);
  });

  it('not-found with any other code leaves the group in use, with no replace and no retry', async () => {
    const s = setup({ held: ['HELDGRP1'], reads: [notFound('market_not_found')] });
    await flush();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([]);
    expect(s.lines.some((l) => l.includes('the check of the group main holds found no group'))).toBe(true);
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('a key change\'s re-check (the read key arrived after init) with not_found replaces the group', async () => {
    const s = setup({ held: ['OLDGRP1'], reads: [failed('no-read-key'), notFound('not_found')], steps: [created('NEWGRP2')] });
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.keeper.orderGroupId()).toBe('OLDGRP1');
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    expect(s.lines).toContain('order group: the group main holds is not in the trading account; another is made');
  });

  it.each(['no-read-key', 'synthetic'])('a read refused with %s waits, and the next keysChanged checks again', async (code) => {
    const s = setup({ held: ['HELDGRP1'], reads: [failed(code), notFound('order_group_not_found')], steps: [created('NEWGRP2')] });
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    expect(s.pending()).toEqual([]); // no timer: only the keys wake it
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.createGroup).not.toHaveBeenCalled();
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['HELDGRP1'] }]);
  });

  it('keeps waiting through repeated no-read-key reads, then one ok read ends the check', async () => {
    const s = setup({ held: ['HELDGRP1'], reads: [failed('no-read-key'), failed('no-read-key')] });
    await flush();
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(3); // ok
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(3);
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
  });

  it.each(['unreadable', 'other', 'too_many_requests', 'not-sent'])('any other failed read (%s) leaves the group in use, with no retry', async (code) => {
    const s = setup({ held: ['HELDGRP1'], reads: [failed(code)] });
    await flush();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.pending()).toEqual([]);
    expect(s.lines.some((l) => l.includes('the check of the group main holds failed'))).toBe(true);
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it.each([['rejects', 'reject' as ReadStep], ['throws at once', 'sync-throw' as ReadStep]])('a getGroup that %s counts as a failed read', async (_name, step) => {
    const s = setup({ held: ['HELDGRP1'], reads: [step] });
    await flush();
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.lines.some((l) => l.includes('the check of the group main holds failed (unreadable)'))).toBe(true);
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('a check that finishes after the group was replaced changes nothing', async () => {
    const d = deferred<GroupRead>();
    const s = setup({ held: ['OLDGRP1'], reads: [d], steps: [created('NEWGRP2')] });
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1'));
    await flush();
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    d.resolve(notFound('order_group_not_found'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toHaveLength(1);
    s.keeper.onSaved('NEWGRP2');
    expect(s.keeper.orderGroupId()).toBe('NEWGRP2');
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('a check that finishes after stop changes nothing', async () => {
    const d = deferred<GroupRead>();
    const s = setup({ held: ['OLDGRP1'], reads: [d] });
    s.keeper.stop();
    d.resolve(notFound('order_group_not_found'));
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.reports).toEqual([]);
    expect(s.pending()).toEqual([]);
  });

  it('a keysChanged after stop checks nothing', async () => {
    const s = setup({ held: ['HELDGRP1'], reads: [failed('no-read-key')] });
    await flush();
    s.keeper.stop();
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('a trip before the answer: the answer changes nothing, and no check follows the trip', async () => {
    const d = deferred<GroupRead>();
    const s = setup({ held: ['HELDGRP1'], reads: [d] });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    d.resolve(notFound('order_group_not_found'));
    await flush();
    expect(s.createGroup).not.toHaveBeenCalled();
    expect(s.trips()).toBe(1);
    // a trip while the check waits for the read key: no check after it
    const w = setup({ held: ['HELDGRP1'], reads: [failed('no-read-key')] });
    await flush();
    w.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    w.keeper.keysChanged();
    await flush();
    expect(w.getGroup).toHaveBeenCalledTimes(1);
  });

  it('no check when the keeper made its own group, nor at a key change', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    s.keeper.keysChanged();
    s.keeper.onSaved('MADEGRP1');
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).not.toHaveBeenCalled();
  });

  it('no check of a group made to replace a held one', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2')] });
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1'));
    await flush();
    s.keeper.onSaved('NEWGRP2');
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1); // the start's check of the old group only
    expect(s.getGroup).toHaveBeenCalledWith('OLDGRP1');
  });

  it('only one check, however often the keys change', async () => {
    const d = deferred<GroupRead>();
    const s = setup({ held: ['HELDGRP1'], reads: [d] });
    s.keeper.keysChanged(); // while the check is in flight
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
    d.resolve(ok('HELDGRP1'));
    await flush();
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('no check follows a trip or the press that ends it, so no read ever learns of a trip', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    await flush();
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    s.stopping.set(true);
    s.stopping.set(false);
    s.keeper.keysChanged();
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(1);
  });

  it('the check lines carry no group ID', async () => {
    const s = setup({ held: ['SECRETGRPheld'], reads: [failed('no-read-key'), notFound('order_group_not_found')], steps: [created('SECRETGRPmade')] });
    await flush();
    s.keeper.keysChanged();
    await flush();
    expect(s.lines.length).toBeGreaterThan(3);
    for (const line of s.lines) expect(line).not.toContain('SECRETGRP');
  });
});

describe('the group keeper: a key change', () => {
  it('during a retry wait makes at once, clears the timer and starts the wait over', async () => {
    const s = setup({ steps: [refused(500, 'other'), refused(500, 'other'), refused(500, 'other'), created('MADEGRP1')] });
    await flush();
    const first = s.pending()[0];
    expect(first?.ms).toBe(MAKE_AGAIN_FIRST_MS);
    s.fire(first);
    await flush(); // the second refusal: the wait doubled
    const second = s.pending()[0];
    expect(second?.ms).toBe(2 * MAKE_AGAIN_FIRST_MS);
    s.keeper.keysChanged();
    expect(second?.cleared).toBe(true);
    expect(s.createGroup).toHaveBeenCalledTimes(3);
    await flush(); // refused again: the wait is the first again
    expect(s.pending()).toHaveLength(1);
    expect(s.pending()[0]?.ms).toBe(MAKE_AGAIN_FIRST_MS);
    s.fire(s.pending()[0]);
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(4);
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
  });

  it('during a make that then fails locally makes again once', async () => {
    const d = deferred();
    const s = setup({ steps: [d, refused(0, 'no-trading-key'), created('MADEGRP1')] });
    s.keeper.keysChanged();
    s.keeper.keysChanged();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    d.resolve(refused(0, 'no-trading-key'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2); // at once, once, though refused locally again
    expect(s.reports).toEqual([]);
    expect(s.pending()).toEqual([]);
    s.keeper.keysChanged(); // not lost either: the next change makes again
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(3);
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
  });

  it('during a make that is then refused by Kalshi makes again at once, once, with the wait starting over', async () => {
    const d = deferred();
    const s = setup({ steps: [d, refused(500, 'other'), refused(500, 'other')] });
    s.keeper.keysChanged();
    d.resolve({ kind: 'unknown' });
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.pending()).toHaveLength(1);
    expect(s.pending()[0]?.ms).toBe(MAKE_AGAIN_FIRST_MS);
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
  });

  it('during a make that succeeds makes no second group (the new group is checked once)', async () => {
    const d = deferred();
    const s = setup({ steps: [d, created('MADEGRP2')] });
    s.keeper.keysChanged();
    d.resolve(created('MADEGRP1'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
    // a later local refusal does not act on the old change
    s.keeper.onUpdate(upd('deleted', 'MADEGRP1'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
  });

  it('after stop a make in flight that was told of a key change makes no more', async () => {
    const d = deferred();
    const s = setup({ steps: [d] });
    s.keeper.keysChanged();
    s.keeper.stop();
    d.resolve(refused(0, 'no-trading-key'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
  });

  it('a flag left by a make that created a group does not make the next, refused make try again at once', async () => {
    const d = deferred();
    // The first make is the deferred one (it resolves with a created group); the second, after the delete, is refused by Kalshi.
    const s = setup({ steps: [d, refused(500, 'other')] });
    s.keeper.keysChanged(); // during the first make
    d.resolve(created('MADEGRP1'));
    await flush();
    s.keeper.onSaved('MADEGRP1');
    s.keeper.onUpdate(upd('deleted', 'MADEGRP1')); // the second make: refused by Kalshi
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2); // no third make at once
    expect(s.pending()).toHaveLength(1);
    expect(s.pending()[0]?.ms).toBe(MAKE_AGAIN_FIRST_MS);
    expect(s.lines).not.toContain('order group: the keys changed during the make; trying again at once');
  });

  it('the wait starts over after the make at once: a retry timer\'s make met by a key change and refused again waits the first wait', async () => {
    const d = deferred();
    const s = setup({ steps: [refused(500, 'other'), d, refused(500, 'other')] });
    await flush();
    expect(s.pending()[0]?.ms).toBe(30_000); // the wait is now doubled for the next refusal
    s.fire(s.pending()[0]); // the second make, in flight
    s.keeper.keysChanged();
    d.resolve(refused(500, 'other'));
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(3); // the third, at once
    expect(s.pending()).toHaveLength(1);
    expect(s.pending()[0]?.ms).toBe(30_000);
  });
});

describe('the group keeper: a timer that could not be cleared', () => {
  it('a retry timer that could not be cleared makes nothing once a group is held', async () => {
    const s = setup({ throwClearTimer: true, steps: [refused(500, 'other'), created('MADEGRP1'), created('MADEGRP2')] });
    await flush();
    const stale = s.timers[0];
    expect(stale?.ms).toBe(MAKE_AGAIN_FIRST_MS);
    s.keeper.keysChanged(); // makes at once; the timer stays
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
    stale?.fn();
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports).toHaveLength(1);
  });

  it('a report timer that could not be cleared reports nothing while no group is held', async () => {
    const s = setup({ throwClearTimer: true, steps: [created('MADEGRP1'), refused(500, 'other')] });
    await flush();
    const stale = s.timers[0]; // the report timer of MADEGRP1
    expect(stale?.ms).toBe(REPORT_AGAIN_MS);
    s.keeper.onUpdate(upd('deleted', 'MADEGRP1')); // the group is gone; the next make is refused
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    stale?.fn();
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
  });

  it('a trip timer that could not be cleared tells main nothing of a trip that is over', () => {
    const s = setup({ throwClearTimer: true, held: ['HELDGRP1'] });
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    const stale = s.timers[0];
    expect(s.trips()).toBe(1);
    s.stopping.set(true);
    s.stopping.set(false); // the press ends: the trip is over
    stale?.fn();
    expect(s.trips()).toBe(1);
    expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
  });
});

describe('the group keeper: replaces, its copy, its repeats and its size', () => {
  it('the list reported is a copy: changing it changes no later report', async () => {
    const s = setup({ held: ['OLDGRP1'], steps: [created('NEWGRP2')] });
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1'));
    await flush();
    const first = s.reports[0]?.replaces;
    expect(first).toEqual(['OLDGRP1']);
    first?.push('JUNKGRP9');
    s.fire(s.pending()[0]); // the report again
    expect(s.reports).toHaveLength(2);
    expect(s.reports[1]?.replaces).toEqual(['OLDGRP1']);
    expect(s.reports[1]?.replaces).not.toBe(first);
  });

  it('a group replaced twice is listed once (a make that returns an ID already replaced)', async () => {
    const s = setup({ held: ['GRPONE1'], steps: [created('GRPONE1'), created('GRPTWO2')] });
    s.keeper.onUpdate(upd('deleted', 'GRPONE1'));
    await flush();
    expect(s.reports[0]).toEqual({ id: 'GRPONE1', replaces: ['GRPONE1'] });
    s.keeper.onUpdate(upd('deleted', 'GRPONE1')); // the same ID, replaced again
    await flush();
    expect(s.reports[1]).toEqual({ id: 'GRPTWO2', replaces: ['GRPONE1'] });
  });

  it('REPLACES_MAX is 20, and 25 replaced groups leave the newest 20', async () => {
    expect(REPLACES_MAX).toBe(20);
    const ids = Array.from({ length: 27 }, (_v, i) => `GRP${String(i).padStart(3, '0')}`);
    const s = setup({ held: [ids[0]], steps: ids.slice(1).map((g) => created(g)) });
    for (let i = 0; i < 26; i++) {
      s.keeper.onUpdate(upd('deleted', ids[i] as string));
      await flush();
    }
    const last = s.reports.at(-1);
    expect(last?.id).toBe('GRP026');
    expect(last?.replaces).toHaveLength(20);
    expect(last?.replaces?.[0]).toBe('GRP006');
    expect(last?.replaces?.[19]).toBe('GRP025');
  });

  it('REPORT_AGAIN_MS is 30 seconds', () => {
    expect(REPORT_AGAIN_MS).toBe(30_000);
  });
});

describe('the group keeper: no group held, an ID of nothing', () => {
  it('a feed update with no group ID, while a make is in flight, is no trip', async () => {
    const d = deferred();
    const s = setup({ steps: [d] });
    s.keeper.onUpdate({ eventType: 'triggered' } as never);
    s.keeper.onUpdate({ eventType: 'triggered', orderGroupId: undefined } as never);
    expect(s.trips()).toBe(0);
    expect(s.lines.some((l) => l.includes('tripped'))).toBe(false);
    d.resolve(created('MADEGRP1'));
    await flush();
    s.keeper.onSaved('MADEGRP1');
    expect(s.keeper.orderGroupId()).toBe('MADEGRP1');
    expect(s.trips()).toBe(0);
  });

  it('a refusal with no group ID, while a make is in flight, is no trip', async () => {
    const d = deferred();
    const s = setup({ steps: [d] });
    s.keeper.onOrderRefused(undefined as never, 'exceeded_order_group_contracts_limit');
    s.keeper.onOrderRefused(undefined as never, 'order_group_not_found');
    expect(s.trips()).toBe(0);
    expect(s.lines.some((l) => l.includes('tripped'))).toBe(false);
    d.resolve(created('MADEGRP1'));
    await flush();
    s.keeper.onSaved('MADEGRP1');
    expect(s.keeper.orderGroupId()).toBe('MADEGRP1');
    expect(s.trips()).toBe(0);
  });

  it('a non-string save, while no group is held, saves nothing and keeps replaces', async () => {
    const d = deferred();
    const s = setup({ held: ['OLDGRP1'], steps: [d] });
    s.keeper.onUpdate(upd('deleted', 'OLDGRP1')); // no group now: the make is in flight
    s.keeper.onSaved(undefined);
    s.keeper.onSaved(null);
    expect(s.lines).not.toContain('order group: main saved the group; orders may carry it');
    d.resolve(created('NEWGRP2'));
    await flush();
    expect(s.reports).toEqual([{ id: 'NEWGRP2', replaces: ['OLDGRP1'] }]);
    expect(s.keeper.orderGroupId()).toBeUndefined();
  });
});

describe('the group keeper: a stopped keeper logs nothing and changes nothing', () => {
  it('takes no update, refusal, key change or change of stopping', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    await flush();
    s.keeper.stop();
    const before = [...s.lines];
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    s.keeper.onUpdate(upd('deleted', 'HELDGRP1'));
    s.keeper.onOrderRefused('HELDGRP1', 'exceeded_order_group_contracts_limit');
    s.keeper.onOrderRefused('HELDGRP1', 'order_group_not_found');
    s.keeper.keysChanged();
    s.stopping.set(true);
    s.stopping.set(false);
    await flush();
    expect(s.lines).toEqual(before);
  });

  it('takes no feed update (triggered, deleted) on its own', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    await flush();
    s.keeper.stop();
    const before = [...s.lines];
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(s.lines).toEqual(before);
    s.keeper.onUpdate(upd('deleted', 'HELDGRP1'));
    expect(s.lines).toEqual(before);
  });

  it('takes no refusal (the limit, not found) on its own', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    await flush();
    s.keeper.stop();
    const before = [...s.lines];
    s.keeper.onOrderRefused('HELDGRP1', 'exceeded_order_group_contracts_limit');
    expect(s.lines).toEqual(before);
    s.keeper.onOrderRefused('HELDGRP1', 'order_group_not_found');
    expect(s.lines).toEqual(before);
  });

  it('takes no save of a group still unsaved', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    s.keeper.stop();
    const before = [...s.lines];
    s.keeper.onSaved('MADEGRP1');
    expect(s.lines).toEqual(before);
    expect(s.lines).not.toContain('order group: main saved the group; orders may carry it');
  });

  it('no longer follows stopping: a trip is not ended after stop', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    await flush();
    s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    s.keeper.stop();
    const before = [...s.lines];
    s.stopping.set(true);
    s.stopping.set(false);
    expect(s.lines).toEqual(before);
    expect(s.lines).not.toContain('order group: the end of a press ends the trip');
  });

  it.each([
    ['ok', ok('OLDGRP1')],
    ['not found', notFound('order_group_not_found')],
    ['not found with the plain not_found', notFound('not_found')],
    ['not found with another code', notFound('market_not_found')],
    ['failed', failed('other')],
    ['waiting for the read key', failed('no-read-key')],
  ] as [string, GroupRead][])('an answer to the check (%s) that comes after stop is not acted on or logged', async (_name, answer) => {
    const d = deferred<GroupRead>();
    const s = setup({ held: ['OLDGRP1'], reads: [d] });
    s.keeper.stop();
    const before = [...s.lines];
    d.resolve(answer);
    await flush();
    expect(s.lines).toEqual(before);
    expect(s.createGroup).not.toHaveBeenCalled();
  });
});

describe('the group keeper: the log lines, word for word', () => {
  it('a clean list of held IDs, and an empty one, log no "not of the expected form" line', async () => {
    const line = 'order group: a group main holds is not of the expected form; it is not used';
    const clean = setup({ held: ['GOODGRP1', 'GOODGRP2'] });
    await flush();
    expect(clean.lines).not.toContain(line);
    const empty = setup({ held: [] });
    await flush();
    expect(empty.lines).not.toContain(line);
  });

  it.each([
    ['an unknown outcome', { kind: 'unknown' } as Step],
    ['a rejected call', 'reject' as Step],
    ['a call that throws at once', 'sync-throw' as Step],
  ])('%s logs "the group may not have been made"', async (_name, step) => {
    const s = setup({ steps: [step] });
    await flush();
    expect(s.lines).toContain('order group: the group may not have been made; trying again later');
  });

  it('a refusal by Kalshi logs its status and code', async () => {
    const s = setup({ steps: [refused(500, 'other')] });
    await flush();
    expect(s.lines).toContain('order group: Kalshi refused the group (500 other); trying again later');
  });

  it('a make at once after a key change during the make logs its line', async () => {
    const d = deferred();
    const s = setup({ steps: [d, refused(500, 'other'), refused(500, 'other')] });
    s.keeper.keysChanged();
    d.resolve({ kind: 'unknown' });
    await flush();
    expect(s.lines).toContain('order group: the keys changed during the make; trying again at once');
  });

  it('main\'s save logs its line', async () => {
    const s = setup({ steps: [created('MADEGRP1')] });
    await flush();
    s.keeper.onSaved('MADEGRP1');
    expect(s.lines).toContain('order group: main saved the group; orders may carry it');
  });

  it('a trip from the feed, and one from a refusal, log their lines', () => {
    const feed = setup({ held: ['HELDGRP1'] });
    feed.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(feed.lines).toContain('order group: the group tripped (the feed says triggered); main is told to run a press');
    const refusal = setup({ held: ['HELDGRP1'] });
    refusal.keeper.onOrderRefused('HELDGRP1', 'exceeded_order_group_contracts_limit');
    expect(refusal.lines).toContain(
      'order group: the group tripped (an order in it was refused: the group is triggered); main is told to run a press',
    );
  });

  it.each(['no-read-key', 'synthetic'])('a check waiting for the read key (%s) logs its line, with no group ID', async (code) => {
    const s = setup({ held: ['SECRETGRPheld'], reads: [failed(code)] });
    await flush();
    expect(s.lines).toContain(`order group: the group main holds is not checked yet (${code}); it is checked when the keys change`);
    for (const line of s.lines) expect(line).not.toContain('SECRETGRP');
  });

  it('a not-found check with another code logs its line, with no group ID', async () => {
    const s = setup({ held: ['SECRETGRPheld'], reads: [notFound('market_not_found')] });
    await flush();
    expect(s.lines).toContain('order group: the check of the group main holds found no group, but not as "not found" (market_not_found); the group stays in use');
    for (const line of s.lines) expect(line).not.toContain('SECRETGRP');
  });

  it('a not_found check logs the fixed line of the trading account, with no group ID', async () => {
    const s = setup({ held: ['SECRETGRPheld'], reads: [notFound('not_found')], steps: [created('SECRETGRPmade')] });
    await flush();
    expect(s.lines).toContain('order group: the group main holds is not in the trading account; another is made');
    for (const line of s.lines) expect(line).not.toContain('SECRETGRP');
  });

  it('the kept line and the replace line of an order\'s not_found are fixed, with no group ID', async () => {
    const s = setup({ held: ['SECRETGRPheld'], reads: [ok('SECRETGRPheld'), notFound('not_found'), ok('SECRETGRPmade')], steps: [created('SECRETGRPmade')] });
    await flush(); // the start's check
    s.keeper.onOrderRefused('SECRETGRPheld', 'not_found');
    await flush();
    s.keeper.onSaved('SECRETGRPmade');
    s.keeper.onOrderRefused('SECRETGRPmade', 'not_found');
    expect(s.lines).toContain('order group: an order carrying the group was refused not_found and the group is not found in the trading account; another is made');
    expect(s.lines).toContain('order group: an order was refused order_group_not_found or not_found again within a minute; the group is kept (an order on another exchange index?)');
    for (const line of s.lines) expect(line).not.toContain('SECRETGRP');
  });

  it('a failed check logs its line, with no group ID', async () => {
    const s = setup({ held: ['SECRETGRPheld'], reads: [failed('other')] });
    await flush();
    expect(s.lines).toContain('order group: the check of the group main holds failed (other); the group stays in use');
    for (const line of s.lines) expect(line).not.toContain('SECRETGRP');
  });
});

describe('the group keeper: the default timers', () => {
  it('sets a timer of REPORT_AGAIN_MS that does not keep the process alive, and the save clears it', async () => {
    vi.useFakeTimers();
    const set = vi.spyOn(globalThis, 'setTimeout');
    try {
      const reports: string[] = [];
      const keeper = createGroupKeeper({
        orders: {
          createGroup: vi.fn(() => Promise.resolve(created('MADEGRP1'))),
          getGroup: vi.fn(() => Promise.resolve(ok('MADEGRP1'))),
        } as unknown as Pick<OrderClient, 'createGroup' | 'getGroup' | 'updateGroupLimit'>,
        stopping: stoppingView(createStoppingState(false)),
        exchangeIndex: 0,
        held: [],
        report: (id) => {
          reports.push(id);
        },
        tripped: () => undefined,
        log: () => undefined,
      });
      await flush();
      expect(reports).toEqual(['MADEGRP1']);
      expect(set).toHaveBeenCalledTimes(1);
      expect(set).toHaveBeenCalledWith(expect.any(Function), 30_000);
      const timer = set.mock.results[0]?.value as { hasRef(): boolean };
      expect(timer.hasRef()).toBe(false); // unref'd
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(29_999);
      expect(reports).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(reports).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(1);
      keeper.onSaved('MADEGRP1'); // the default clear
      expect(vi.getTimerCount()).toBe(0);
      keeper.stop();
    } finally {
      set.mockRestore();
      vi.useRealTimers();
    }
  });

  it('the order-refusal window runs on Date.now when no clock is given', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const reports: string[] = [];
      let made = 0;
      const keeper = createGroupKeeper({
        orders: {
          createGroup: vi.fn(() => Promise.resolve(created(`MADEGRP${++made}`))),
          getGroup: vi.fn(() => Promise.resolve(ok('HELDGRP1'))),
        } as unknown as Pick<OrderClient, 'createGroup' | 'getGroup' | 'updateGroupLimit'>,
        stopping: stoppingView(createStoppingState(false)),
        exchangeIndex: 0,
        held: ['HELDGRP1'],
        report: (id) => {
          reports.push(id);
        },
        tripped: () => undefined,
        log: () => undefined,
      });
      await flush();
      keeper.onOrderRefused('HELDGRP1', 'order_group_not_found');
      await flush();
      expect(reports).toEqual(['MADEGRP1']);
      keeper.onSaved('MADEGRP1');
      vi.setSystemTime(1_000_000 + ORDER_REFUSAL_REPLACE_MIN_MS - 1);
      keeper.onOrderRefused('MADEGRP1', 'order_group_not_found'); // kept
      await flush();
      expect(reports).toEqual(['MADEGRP1']);
      vi.setSystemTime(1_000_000 + ORDER_REFUSAL_REPLACE_MIN_MS);
      keeper.onOrderRefused('MADEGRP1', 'order_group_not_found');
      await flush();
      expect(reports).toEqual(['MADEGRP1', 'MADEGRP2']);
      keeper.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---- the caps' lift moves the group's limit (step 13b, KaDesk's decision 59 point 5)

const refusedUpdate = (status = 400, code = 'invalid_parameters'): GroupDone => ({ kind: 'refused', status, code: code as never });
const LIMIT_LINES = {
  raised: 'order group: the limit is raised to 100 contracts (the caps are lifted)',
  set: 'order group: the limit is set to 3 contracts (the caps hold)',
};

describe('the group keeper: the limits', () => {
  it('constants: 3 contracts normally, 100 while the caps are lifted, and the lowering retry waits 5 s doubling to 300 s', () => {
    expect(GROUP_LIMIT).toBe(300);
    expect(LIFTED_GROUP_LIMIT).toBe(10_000);
    expect(LIMIT_AGAIN_FIRST_MS).toBe(5_000);
    expect(LIMIT_AGAIN_MAX_MS).toBe(300_000);
  });

  describe('capsChanged raises when lifted and lowers when not', () => {
    it('raises the held group to LIFTED_GROUP_LIMIT when the caps are lifted, with a fixed line and no group ID', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: false });
      await flush();
      s.caps.lifted = true;
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1);
      expect(s.updateGroupLimit).toHaveBeenCalledWith('HELDGRP1', 10_000);
      expect(s.lines).toContain(LIMIT_LINES.raised);
      expect(s.lines.some((l) => l.includes('HELDGRP1'))).toBe(false);
      expect(s.pending()).toEqual([]);
    });

    it('lowers it to GROUP_LIMIT when the caps are back, and asks for nothing more once the limit is the one in force', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: true });
      await flush();
      s.keeper.capsChanged();
      await flush();
      s.caps.lifted = false;
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([
        ['HELDGRP1', 10_000],
        ['HELDGRP1', 300],
      ]);
      expect(s.lines).toContain(LIMIT_LINES.set);
      s.keeper.capsChanged(); // already at 300
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(2);
    });

    it('a raised group that is raised again is not sent a second time', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: true });
      s.keeper.capsChanged();
      await flush();
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1);
    });

    it('a made group at 300 asks for nothing when the caps still hold', async () => {
      const s = setup({ steps: [created('MADEGRP1')], lifted: false });
      await flush();
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
    });

    it('an unknown limit (a held group, never touched) is set to GROUP_LIMIT when the caps hold at a change', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: false });
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledWith('HELDGRP1', 300);
    });

    it('no capsLifted option, a throw, and any answer but exactly true are the caps holding: never a raise', async () => {
      const answers: [string, Parameters<typeof setup>[0]][] = [
        ['absent', {}],
        ['a throw', { lifted: () => { throw new Error('boom'); } }],
        ['1', { lifted: () => 1 }],
        ['"true"', { lifted: () => 'true' }],
        ['undefined', { lifted: () => undefined }],
        ['an object', { lifted: () => ({}) }],
      ];
      for (const [name, o] of answers) {
        const s = setup({ held: ['HELDGRP1'], ...o });
        s.keeper.capsChanged();
        await flush();
        expect(s.updateGroupLimit.mock.calls, name).toEqual([['HELDGRP1', 300]]);
      }
    });

    it('a make with such an answer is made at GROUP_LIMIT', async () => {
      const s = setup({ lifted: () => 'yes' });
      await flush();
      expect(s.createGroup).toHaveBeenCalledWith(300);
    });
  });

  describe('a failed raise is tried again until it succeeds', () => {
    it('a refused, not-found, unknown, rejecting or throwing raise tries once, sets one 5 s timer, and logs a fixed line', async () => {
      const failures: UpdateStep[] = [refusedUpdate(), { kind: 'not-found', code: 'order_group_not_found' as never }, { kind: 'unknown' }, 'reject', 'sync-throw'];
      for (const failure of failures) {
        const s = setup({ held: ['HELDGRP1'], lifted: true, updates: [failure] });
        s.keeper.capsChanged();
        await flush();
        expect(s.updateGroupLimit, JSON.stringify(failure)).toHaveBeenCalledTimes(1);
        expect(s.pending().map((t) => t.ms), JSON.stringify(failure)).toEqual([5_000]);
        expect(s.lines.some((l) => l.startsWith('order group: the limit could not be raised (') && l.endsWith('trying again later')), JSON.stringify(failure)).toBe(true);
        expect(s.lines.some((l) => l.includes('HELDGRP1'))).toBe(false);
      }
    });

    it('the timer sends the raise again, the wait doubles, and the retry ends once it succeeds', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: true, updates: [refusedUpdate(503, 'other'), { kind: 'unknown' }] });
      s.keeper.capsChanged();
      await flush();
      expect(s.pending().map((t) => t.ms)).toEqual([5_000]);
      s.fire(s.pending()[0]);
      await flush();
      expect(s.pending().map((t) => t.ms)).toEqual([10_000]);
      s.fire(s.pending()[0]);
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([
        ['HELDGRP1', 10_000],
        ['HELDGRP1', 10_000],
        ['HELDGRP1', 10_000],
      ]);
      expect(s.lines).toContain(LIMIT_LINES.raised);
      expect(s.pending()).toEqual([]);
    });

    it('a retry that fires after the lift ended sends nothing: a group still at 300 is not loosened or sent a lowering', async () => {
      const s = setup({ steps: [created('MADEGRP1')], lifted: false, updates: [refusedUpdate()] });
      await flush();
      s.keeper.onSaved('MADEGRP1'); // no report timer left
      s.caps.lifted = true;
      s.keeper.capsChanged();
      await flush();
      expect(s.pending()).toHaveLength(1);
      s.caps.lifted = false; // no capsChanged: only the timer fires
      s.fire(s.pending()[0]);
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1);
      expect(s.pending()).toEqual([]);
    });

    it('the next change tries the raise again; success then sets the limit', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: true, updates: [refusedUpdate(), { kind: 'done' }] });
      s.keeper.capsChanged();
      await flush();
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(2);
      expect(s.lines).toContain(LIMIT_LINES.raised);
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(2);
    });

    it('a refused raise leaves the limit at 300: the lift ending sends no lowering', async () => {
      const s = setup({ steps: [created('MADEGRP1')], lifted: false, updates: [refusedUpdate()] });
      await flush();
      s.caps.lifted = true;
      s.keeper.capsChanged();
      await flush();
      s.caps.lifted = false;
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1);
    });

    it('a raise whose outcome is unknown leaves the limit unknown: the lift ending sends a lowering', async () => {
      const s = setup({ steps: [created('MADEGRP1')], lifted: false, updates: [{ kind: 'unknown' }] });
      await flush();
      s.caps.lifted = true;
      s.keeper.capsChanged();
      await flush();
      s.caps.lifted = false;
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([
        ['MADEGRP1', 10_000],
        ['MADEGRP1', 300],
      ]);
    });
  });

  describe('a lowering that fails is tried again until it succeeds', () => {
    async function raised(updates: UpdateStep[]) {
      const s = setup({ held: ['HELDGRP1'], lifted: true, updates: [{ kind: 'done' }, ...updates] });
      s.keeper.capsChanged();
      await flush();
      s.caps.lifted = false;
      s.keeper.capsChanged();
      await flush();
      return s;
    }

    it('waits 5 s, then doubles to the most, and stops once it succeeds', async () => {
      const failures: UpdateStep[] = Array.from({ length: 12 }, () => refusedUpdate(503, 'other'));
      const s = await raised(failures);
      const waits: number[] = [];
      for (let i = 0; i < 11; i++) {
        const t = s.pending();
        expect(t, `after failure ${i}`).toHaveLength(1);
        waits.push(t[0]!.ms);
        s.fire(t[0]);
        await flush();
      }
      expect(waits.slice(0, 5)).toEqual([5_000, 10_000, 20_000, 40_000, 80_000]);
      expect(Math.max(...waits)).toBe(LIMIT_AGAIN_MAX_MS);
      expect(waits.slice(-2)).toEqual([LIMIT_AGAIN_MAX_MS, LIMIT_AGAIN_MAX_MS]);
      expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000, 300_000, 300_000]);
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1 + 1 + 11);
      // the next answer is `done`
      expect(s.pending()).toHaveLength(1);
      s.fire(s.pending()[0]);
      await flush();
      expect(s.lines).toContain(LIMIT_LINES.set);
      expect(s.pending()).toEqual([]);
      expect(s.updateGroupLimit).toHaveBeenLastCalledWith('HELDGRP1', 300);
    });

    it('a not-found, an unknown outcome, a rejection and a throw are all retried', async () => {
      const s = await raised([{ kind: 'not-found', code: 'order_group_not_found' as never }, { kind: 'unknown' }, 'reject', 'sync-throw']);
      for (let i = 0; i < 4; i++) {
        expect(s.pending()).toHaveLength(1);
        s.fire(s.pending()[0]);
        await flush();
      }
      expect(s.pending()).toHaveLength(0);
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(6);
      expect(s.lines.filter((l) => l.startsWith('order group: the limit could not be set to 3 contracts (') && l.endsWith('trying again later'))).toHaveLength(4);
      expect(s.lines).toContain(LIMIT_LINES.set);
    });

    it('a change while a lowering waits sends it at once, and the retry ends once it succeeds', async () => {
      const s = await raised([refusedUpdate(), refusedUpdate()]);
      expect(s.pending()[0]!.ms).toBe(5_000);
      s.fire(s.pending()[0]);
      await flush();
      expect(s.pending()[0]!.ms).toBe(10_000);
      s.keeper.capsChanged(); // the same state: sent at once, and a later failure waits 5 s again
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(4);
      expect(s.pending()).toEqual([]);
    });

    it('a failure after a change waits 5 s again, not the doubled wait', async () => {
      const s = await raised([refusedUpdate(), refusedUpdate(), refusedUpdate()]);
      s.fire(s.pending()[0]);
      await flush();
      expect(s.pending()[0]!.ms).toBe(10_000);
      s.keeper.capsChanged(); // fails again: a new change starts the wait over
      await flush();
      expect(s.pending()).toHaveLength(1);
      expect(s.pending()[0]!.ms).toBe(5_000);
    });

    it('the lift coming back ends the retry: the pending timer is cleared and nothing is sent, as the group is still at the lifted limit', async () => {
      const s = await raised([refusedUpdate()]);
      const t = s.pending();
      expect(t).toHaveLength(1);
      s.caps.lifted = true;
      s.keeper.capsChanged();
      await flush();
      // the lowering failed, so the group is still at the lifted limit: nothing is sent, and the retry is gone
      expect(t[0]!.cleared).toBe(true);
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(2);
      expect(s.pending()).toEqual([]);
      s.caps.lifted = false;
      s.keeper.capsChanged(); // the lowering starts again
      await flush();
      expect(s.updateGroupLimit).toHaveBeenLastCalledWith('HELDGRP1', 300);
    });

    it('a change of the keys sends the waiting lowering at once', async () => {
      const s = await raised([refusedUpdate()]);
      const t = s.pending();
      s.keeper.keysChanged();
      await flush();
      expect(t[0]!.cleared).toBe(true);
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(3);
      expect(s.updateGroupLimit).toHaveBeenLastCalledWith('HELDGRP1', 300);
    });

    it('a change of the keys with no lowering waiting sends no update', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: false });
      await flush();
      s.keeper.keysChanged();
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
    });

    it('a group replaced while a lowering waits drops it: the timer is cleared and the new group is made at the limit in force', async () => {
      const s = await raised([refusedUpdate()]);
      const t = s.pending();
      s.keeper.onUpdate(upd('deleted', 'HELDGRP1'));
      await flush();
      expect(t[0]!.cleared).toBe(true);
      expect(s.createGroup).toHaveBeenLastCalledWith(300);
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(2);
    });

    it('stop() clears the waiting timer', async () => {
      const s = await raised([refusedUpdate()]);
      const t = s.pending();
      s.keeper.stop();
      expect(t[0]!.cleared).toBe(true);
    });

    it('a timer that fires after stop() sends nothing', async () => {
      const s = await raised([refusedUpdate()]);
      const t = s.pending()[0]!;
      s.keeper.stop();
      s.fire(t);
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(2);
    });
  });

  describe('a make while lifted', () => {
    it('is made at LIFTED_GROUP_LIMIT, with the line saying 100 contracts, and no update follows', async () => {
      const s = setup({ steps: [created('MADEGRP1')], lifted: true });
      await flush();
      expect(s.createGroup).toHaveBeenCalledTimes(1);
      expect(s.createGroup).toHaveBeenCalledWith(10_000);
      expect(s.lines).toContain('order group: a group is made (a limit of 100 contracts); main is to save it');
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
      s.keeper.capsChanged(); // the group is already at the limit in force
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
    });

    it('a retried make and a replacement make are each made at the limit in force then', async () => {
      const s = setup({ steps: [refused(500, 'other'), created('MADEGRP1')], lifted: false });
      await flush();
      s.caps.lifted = true;
      s.fire(s.pending()[0]);
      await flush();
      expect(s.createGroup.mock.calls).toEqual([[300], [10_000]]);
      s.keeper.onSaved('MADEGRP1');
      s.caps.lifted = false;
      s.keeper.onUpdate(upd('deleted', 'MADEGRP1'));
      await flush();
      expect(s.createGroup).toHaveBeenLastCalledWith(300);
    });

    it('the lift beginning while the make runs: the new group is raised once created', async () => {
      const d = deferred();
      const s = setup({ steps: [d], lifted: false });
      s.caps.lifted = true;
      s.keeper.capsChanged(); // no group yet
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
      d.resolve(created('MADEGRP1'));
      await flush();
      expect(s.createGroup).toHaveBeenCalledWith(300);
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1);
      expect(s.updateGroupLimit).toHaveBeenCalledWith('MADEGRP1', 10_000);
    });

    it('the lift ending while the make runs: the new group is lowered once created', async () => {
      const d = deferred();
      const s = setup({ steps: [d], lifted: true });
      s.caps.lifted = false;
      d.resolve(created('MADEGRP1'));
      await flush();
      expect(s.createGroup).toHaveBeenCalledWith(10_000);
      expect(s.updateGroupLimit.mock.calls).toEqual([['MADEGRP1', 300]]);
    });
  });

  describe('no update', () => {
    it('while there is no group: a make that waits, a make that runs, a make refused locally', async () => {
      const d = deferred();
      const running = setup({ steps: [d], lifted: true });
      running.keeper.capsChanged();
      const waiting = setup({ steps: [refused(500, 'other')], lifted: true });
      await flush();
      waiting.keeper.capsChanged();
      const local = setup({ steps: [refused(0, 'no-trading-key')], lifted: true });
      await flush();
      local.keeper.capsChanged();
      await flush();
      for (const s of [running, waiting, local]) expect(s.updateGroupLimit).not.toHaveBeenCalled();
    });

    it('after a group is replaced and before the new one is made', async () => {
      const d = deferred();
      const s = setup({ held: ['HELDGRP1'], steps: [d], lifted: true });
      await flush();
      s.keeper.onUpdate(upd('deleted', 'HELDGRP1'));
      await flush();
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
    });

    it('while stopped: capsChanged does nothing', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: true });
      s.keeper.stop();
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
    });

    it('an update that ends after stop() leaves no timer and no line', async () => {
      const d = deferred<GroupDone>();
      const s = setup({ held: ['HELDGRP1'], lifted: true, updates: [d] });
      s.keeper.capsChanged();
      await flush();
      const lines = s.lines.length;
      s.keeper.stop();
      d.resolve(refusedUpdate());
      await flush();
      expect(s.lines).toHaveLength(lines);
      expect(s.pending()).toEqual([]);
    });

    it('while the group is tripped (the choice: neither raised nor lowered, then made when the press ends)', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: false });
      await flush();
      s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
      s.caps.lifted = true;
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
      expect(s.lines).toContain('order group: the limit is not changed while the group is tripped or a press is under way; it is brought to the limit in force when the press ends');
      s.stopping.set(true); // main runs a press
      s.stopping.set(false); // the press ends (main reset the groups)
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 10_000]]);
    });

    it('a lift that ended while tripped is lowered when the press ends, and a press with nothing skipped sends nothing', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: true });
      s.keeper.capsChanged();
      await flush();
      s.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
      s.caps.lifted = false;
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1);
      s.stopping.set(true);
      s.stopping.set(false);
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([
        ['HELDGRP1', 10_000],
        ['HELDGRP1', 300],
      ]);
      s.stopping.set(true);
      s.stopping.set(false);
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(2);
    });

    it('while a press is under way (the kill switch): none, and its end makes the change', async () => {
      const s = setup({ held: ['HELDGRP1'], lifted: true, stopping: true });
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
      s.stopping.set(false);
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 10_000]]);
    });

    it('a stopping state that cannot be read counts as stopping', async () => {
      const state = createStoppingState(false);
      const s = setup({
        held: ['HELDGRP1'],
        lifted: true,
        stoppingOverride: {
          isStopping: () => {
            throw new Error('boom');
          },
          onChange: state.onChange,
        },
      });
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
    });
  });

  describe('one update at a time', () => {
    it('two changes in a row send one update; the lift changing meanwhile sends the other once the first ends', async () => {
      const d = deferred<GroupDone>();
      const s = setup({ held: ['HELDGRP1'], lifted: true, updates: [d] });
      s.keeper.capsChanged();
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1);
      s.caps.lifted = false;
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1);
      d.resolve({ kind: 'done' });
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([
        ['HELDGRP1', 10_000],
        ['HELDGRP1', 300],
      ]);
    });

    it('a stale update after a replace: a group made at the lifted limit while the caps came back is lowered when the old update ends', async () => {
      const update = deferred<GroupDone>();
      const make = deferred();
      const s = setup({ held: ['HELDGRP1'], lifted: true, updates: [update], steps: [make] });
      await flush();
      s.keeper.capsChanged(); // the raise of HELDGRP1 is in flight
      await flush();
      s.keeper.onUpdate(upd('deleted', 'HELDGRP1')); // replaced: a make at the lifted limit starts
      await flush();
      expect(s.createGroup).toHaveBeenCalledWith(10_000);
      s.caps.lifted = false;
      s.keeper.capsChanged(); // no group yet: nothing
      await flush();
      make.resolve(created('MADEGRP1')); // the new group is made at 10,000; the sync waits for the update still in flight
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 10_000]]);
      update.resolve({ kind: 'done' }); // the old group's update ends: the new group is brought to the limit in force
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([
        ['HELDGRP1', 10_000],
        ['MADEGRP1', 300],
      ]);
      expect(s.lines.some((l) => l.includes('HELDGRP1') || l.includes('MADEGRP1'))).toBe(false);
      expect(s.lines).not.toContain(LIMIT_LINES.raised); // the old group's raise is not taken for the new group's
    });

    it('a stale update that ends after a replace is not taken for the new group\'s: a group made at 300 is not sent a lowering', async () => {
      const update = deferred<GroupDone>();
      const s = setup({ held: ['HELDGRP1'], lifted: true, updates: [update] });
      await flush();
      s.keeper.capsChanged(); // the raise of HELDGRP1 is in flight
      await flush();
      s.caps.lifted = false;
      s.keeper.capsChanged(); // the update is still running: the change waits for its end
      s.keeper.onUpdate(upd('deleted', 'HELDGRP1')); // replaced: the new group is made at 300
      await flush();
      expect(s.createGroup).toHaveBeenLastCalledWith(300);
      update.resolve({ kind: 'done' });
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 10_000]]);
      expect(s.pending().filter((t) => t.ms === LIMIT_AGAIN_FIRST_MS)).toEqual([]);
    });

    it('a raise that fails while the lift ended meanwhile is not retried, and no lowering follows (the group is still at 300)', async () => {
      const d = deferred<GroupDone>();
      const s = setup({ steps: [created('MADEGRP1')], lifted: false, updates: [d] });
      await flush();
      s.keeper.onSaved('MADEGRP1');
      s.caps.lifted = true;
      s.keeper.capsChanged();
      await flush();
      s.caps.lifted = false;
      s.keeper.capsChanged();
      d.resolve(refusedUpdate());
      await flush();
      // the raise failed: the limit is still 300, so the lowering has nothing to do
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1);
      expect(s.pending()).toEqual([]);
    });
  });

  describe('the held group read at the start', () => {
    const read = (limit: number | undefined): GroupRead => ({ kind: 'ok', group: { id: 'HELDGRP1', autoCancel: true, contractsLimit: limit } as never });
    const NOT_THREE_LINE = 'order group: the limit of the group main holds is not 3 contracts while the caps hold; it is set to 3';

    it('a limit above GROUP_LIMIT while the caps hold (a lift ended with the app) is lowered to it', async () => {
      const s = setup({ held: ['HELDGRP1'], reads: [read(10_000)], lifted: false });
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 300]]);
      expect(s.lines).toContain(NOT_THREE_LINE);
      expect(s.lines.some((l) => l.includes('HELDGRP1'))).toBe(false);
    });

    it("a group at 200 (KaDesk's decision 5's old limit) is raised to GROUP_LIMIT while the caps hold", async () => {
      const s = setup({ held: ['HELDGRP1'], reads: [read(200)], lifted: false });
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 300]]);
      expect(s.lines).toContain(NOT_THREE_LINE);
      expect(s.lines).toContain(LIMIT_LINES.set);
    });

    it('a group at exactly 300 is left alone, with no update and no line about it', async () => {
      const s = setup({ held: ['HELDGRP1'], reads: [read(300)], lifted: false });
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
      expect(s.lines).not.toContain(NOT_THREE_LINE);
      expect(s.pending()).toEqual([]);
    });

    it('any other limit while the caps hold is set to 300, and while the caps are lifted nothing is changed', async () => {
      for (const [limit, lifted, calls] of [
        [100, false, 1],
        [299, false, 1],
        [301, false, 1],
        [10_000, true, 0],
        [200, true, 0],
        [undefined, true, 0],
      ] as const) {
        const s = setup({ held: ['HELDGRP1'], reads: [read(limit)], lifted });
        await flush();
        expect(s.updateGroupLimit, `${String(limit)} ${String(lifted)}`).toHaveBeenCalledTimes(calls);
        if (calls === 1) expect(s.updateGroupLimit).toHaveBeenCalledWith('HELDGRP1', 300);
      }
    });

    it('a limit the read does not show is not known to be 3 contracts: set while the caps hold', async () => {
      const s = setup({ held: ['HELDGRP1'], reads: [read(undefined)], lifted: false });
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 300]]);
      expect(s.lines).toContain(NOT_THREE_LINE);
    });

    it('a failed read leaves the limit unknown: set while the caps hold, and not while they are lifted', async () => {
      for (const failure of ['reject', 'sync-throw', failed('other')] as const) {
        const s = setup({ held: ['HELDGRP1'], reads: [failure], lifted: false });
        await flush();
        expect(s.updateGroupLimit.mock.calls, JSON.stringify(failure)).toEqual([['HELDGRP1', 300]]);
        expect(s.lines).toContain(NOT_THREE_LINE);
        const t = setup({ held: ['HELDGRP1'], reads: [failure], lifted: true });
        await flush();
        expect(t.updateGroupLimit, JSON.stringify(failure)).not.toHaveBeenCalled();
      }
    });

    it('a check that found no group by another code than not found leaves the limit unknown: set while the caps hold, and not while they are lifted', async () => {
      const s = setup({ held: ['HELDGRP1'], reads: [notFound('market_not_found')], lifted: false });
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 300]]);
      expect(s.lines).toContain(NOT_THREE_LINE);
      const t = setup({ held: ['HELDGRP1'], reads: [notFound('market_not_found')], lifted: true });
      await flush();
      expect(t.updateGroupLimit).not.toHaveBeenCalled();
    });

    it('a read refused for want of a read key sets nothing; the check at the next key change does', async () => {
      const s = setup({ held: ['HELDGRP1'], reads: [failed('no-read-key'), read(undefined)], lifted: false });
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
      s.keeper.keysChanged();
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 300]]);
    });

    it('the press guard still applies: no change while stopping, and the press\'s end makes it', async () => {
      const s = setup({ held: ['HELDGRP1'], reads: [failed('other')], lifted: false, stopping: true });
      await flush();
      expect(s.updateGroupLimit).not.toHaveBeenCalled();
      s.stopping.set(false);
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 300]]);
    });

    it('a change that fails there is retried like any other', async () => {
      const s = setup({ held: ['HELDGRP1'], reads: [read(10_000)], lifted: false, updates: [refusedUpdate()] });
      await flush();
      expect(s.pending()).toHaveLength(1);
      expect(s.pending()[0]!.ms).toBe(5_000);
      s.fire(s.pending()[0]);
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(2);
    });

    it('a raise that fails there leaves the group at its lower limit, is retried with the backoff, and never goes past 300', async () => {
      const s = setup({ held: ['HELDGRP1'], reads: [read(200)], lifted: false, updates: [refusedUpdate(503, 'other'), { kind: 'unknown' }, { kind: 'done' }] });
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 300]]);
      expect(s.pending().map((t) => t.ms)).toEqual([5_000]);
      expect(s.lines.some((l) => l.startsWith('order group: the limit could not be set to 3 contracts (') && l.endsWith('trying again later'))).toBe(true);
      s.fire(s.pending()[0]);
      await flush();
      expect(s.pending().map((t) => t.ms)).toEqual([10_000]);
      s.fire(s.pending()[0]);
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([
        ['HELDGRP1', 300],
        ['HELDGRP1', 300],
        ['HELDGRP1', 300],
      ]);
      expect(s.lines).toContain(LIMIT_LINES.set);
      expect(s.pending()).toEqual([]);
    });

    it('the start\'s raise or lowering meets a lift that begins while its update runs: the limit lands at the one in force, and nothing above 3 is sent while the caps hold', async () => {
      for (const seen of [200, 10_000]) {
        const d = deferred<GroupDone>();
        const s = setup({ held: ['HELDGRP1'], reads: [read(seen)], lifted: false, updates: [d] });
        await flush();
        expect(s.updateGroupLimit.mock.calls, String(seen)).toEqual([['HELDGRP1', 300]]);
        s.caps.lifted = true;
        s.keeper.capsChanged(); // the update is still running: the change waits for its end
        expect(s.updateGroupLimit).toHaveBeenCalledTimes(1);
        d.resolve({ kind: 'done' });
        await flush();
        expect(s.updateGroupLimit.mock.calls, String(seen)).toEqual([
          ['HELDGRP1', 300],
          ['HELDGRP1', 10_000],
        ]);
        expect(s.pending()).toEqual([]);
      }
    });

    it('the start\'s raise meets a lift that begins and ends while its update runs: the group is left at 3 contracts, with no second update', async () => {
      const d = deferred<GroupDone>();
      const s = setup({ held: ['HELDGRP1'], reads: [read(200)], lifted: false, updates: [d] });
      await flush();
      s.caps.lifted = true;
      s.keeper.capsChanged();
      s.caps.lifted = false;
      s.keeper.capsChanged();
      d.resolve({ kind: 'done' });
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 300]]);
      expect(s.pending()).toEqual([]);
    });

    it('a lift that begins before the start\'s read answers: the read sets nothing while lifted, and the lift ending brings the group to 3 contracts', async () => {
      const d = deferred<GroupRead>();
      const s = setup({ held: ['HELDGRP1'], reads: [d], lifted: false });
      await flush();
      s.caps.lifted = true;
      s.keeper.capsChanged(); // the lift raises the group (its limit is not known)
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([['HELDGRP1', 10_000]]);
      d.resolve(read(200));
      await flush();
      expect(s.updateGroupLimit).toHaveBeenCalledTimes(1); // the read's setting is skipped while the caps are lifted
      s.caps.lifted = false;
      s.keeper.capsChanged();
      await flush();
      expect(s.updateGroupLimit.mock.calls).toEqual([
        ['HELDGRP1', 10_000],
        ['HELDGRP1', 300],
      ]);
    });

    it('nothing is changed while a press is under way, the caps are lifted, the check was ended by a trip (a trip clears the check, so nothing is read for) or the keeper has stopped', async () => {
      const stoppingRun = setup({ held: ['HELDGRP1'], reads: [read(200)], lifted: false, stopping: true });
      await flush();
      expect(stoppingRun.updateGroupLimit).not.toHaveBeenCalled();
      const liftedRun = setup({ held: ['HELDGRP1'], reads: [read(200)], lifted: true });
      await flush();
      expect(liftedRun.updateGroupLimit).not.toHaveBeenCalled();
      const trippedRun = setup({ held: ['HELDGRP1'], reads: [read(200)], lifted: false });
      trippedRun.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
      await flush();
      expect(trippedRun.updateGroupLimit).not.toHaveBeenCalled();
      const stoppedRun = setup({ held: ['HELDGRP1'], reads: [read(200)], lifted: false });
      stoppedRun.keeper.stop();
      await flush();
      expect(stoppedRun.updateGroupLimit).not.toHaveBeenCalled();
    });
  });
});

describe('the group keeper: one slot per exchange index (Kenning\'s decision 39)', () => {
  const okOn = (orderGroupId: string, exchangeIndex?: number): GroupRead => ({
    kind: 'ok',
    group: { orderGroupId, contractsLimit: 300, ...(exchangeIndex === undefined ? {} : { exchangeIndex }) } as never,
  });

  it("names the slot's index in every make and every limit update", async () => {
    const s = setup({ exchangeIndex: 2, held: [], lifted: false, steps: [created('MADEGRP1')] });
    await flush();
    expect(s.madeAt).toEqual([2]);
    s.caps.lifted = true;
    s.keeper.capsChanged();
    await flush();
    expect(s.updateGroupLimit.mock.calls).toEqual([['MADEGRP1', LIFTED_GROUP_LIMIT]]);
    expect(s.updatedAt).toEqual([2]);
  });

  it('index 0 makes at index 0', async () => {
    const s = setup({ held: [] });
    await flush();
    expect(s.madeAt).toEqual([0]);
  });

  it.each([0, 2, 3])("the start check's not-found on index %i replaces the group, as on index 0, naming the slot's index", async (exchangeIndex) => {
    for (const code of ['order_group_not_found', 'not_found']) {
      const s = setup({ exchangeIndex, held: ['HELDGRP1'], reads: [notFound(code)], steps: [created('MADEGRP1')] });
      await flush();
      expect(s.createGroup, code).toHaveBeenCalledTimes(1);
      expect(s.madeAt, code).toEqual([exchangeIndex]);
      expect(s.reports, code).toEqual([{ id: 'MADEGRP1', replaces: ['HELDGRP1'] }]);
    }
  });

  it("the lift's lowering back to 3 contracts on index 2 names that index", async () => {
    const s = setup({ exchangeIndex: 2, held: [], lifted: true, steps: [created('MADEGRP1')] });
    await flush();
    expect(s.createGroup.mock.calls).toEqual([[LIFTED_GROUP_LIMIT]]);
    s.caps.lifted = false;
    s.keeper.capsChanged();
    await flush();
    expect(s.updateGroupLimit.mock.calls).toEqual([['MADEGRP1', GROUP_LIMIT]]);
    expect(s.updatedAt).toEqual([2]);
  });

  it.each([
    [0, 'not_found'],
    [2, 'not_found'],
    [3, 'not_found'],
    [0, 'order_group_not_found'],
    [2, 'order_group_not_found'],
    [3, 'order_group_not_found'],
  ] as const)("an order's not_found confirmed by a not-found read on index %i (%s) replaces the group, uses the window, and a second one within the minute is kept with no read", async (exchangeIndex, readCode) => {
    const s = setup({ exchangeIndex, held: ['HELDGRP1'], reads: [ok('HELDGRP1'), notFound(readCode), notFound(readCode)], steps: [created('MADEGRP1'), created('MADEGRP2')] });
    await flush();
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.madeAt).toEqual([exchangeIndex]);
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: ['HELDGRP1'] }]);
    // inside the window: kept, no read
    s.keeper.onSaved('MADEGRP1');
    s.keeper.onOrderRefused('MADEGRP1', 'not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    // a minute on, it is read again and replaced
    s.clock.t += ORDER_REFUSAL_REPLACE_MIN_MS;
    s.keeper.onOrderRefused('MADEGRP1', 'not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(3);
    expect(s.madeAt).toEqual([exchangeIndex, exchangeIndex]);
    expect(s.reports.at(-1)).toEqual({ id: 'MADEGRP2', replaces: ['MADEGRP1'] });
  });

  it.each([0, 2, 3])("an order's own order_group_not_found replaces the group on index %i, at most once a minute", async (exchangeIndex) => {
    const s = setup({ exchangeIndex, held: ['HELDGRP1'], steps: [created('MADEGRP1'), created('MADEGRP2')] });
    await flush();
    s.keeper.onOrderRefused('HELDGRP1', 'order_group_not_found');
    await flush();
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: ['HELDGRP1'] }]);
    expect(s.madeAt).toEqual([exchangeIndex]);
    // a second one within a minute keeps the group
    s.keeper.onSaved('MADEGRP1');
    s.keeper.onOrderRefused('MADEGRP1', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    s.clock.t += ORDER_REFUSAL_REPLACE_MIN_MS;
    s.keeper.onOrderRefused('MADEGRP1', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.madeAt).toEqual([exchangeIndex, exchangeIndex]);
  });

  it.each([0, 2])("a start check that finds the group on another index makes one on the slot's index and keeps the old one in main's list (no `replaces`) (slot %i)", async (exchangeIndex) => {
    const other = exchangeIndex === 0 ? 3 : 0;
    const s = setup({ exchangeIndex, held: ['HELDGRP1'], reads: [okOn('HELDGRP1', other)], steps: [created('MADEGRP1')] });
    await flush();
    expect(s.madeAt).toEqual([exchangeIndex]);
    // Kalshi says the group exists (it may hold orders): main keeps it, so it is not reported as replaced
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
    expect(s.lines).toContain('order group: the group main holds is on another exchange index; another is made');
  });

  it.each([2, 0])("a start check that finds the group on the slot's own index, or naming none, keeps it (slot %i)", async (exchangeIndex) => {
    for (const named of [exchangeIndex, undefined]) {
      const s = setup({ exchangeIndex, held: ['HELDGRP1'], reads: [okOn('HELDGRP1', named)] });
      await flush();
      expect(s.createGroup).not.toHaveBeenCalled();
      expect(s.keeper.orderGroupId()).toBe('HELDGRP1');
    }
  });

  it("a confirming read after an order's not_found that finds the group on another index makes one on the slot's index, without `replaces`, and uses the window", async () => {
    const s = setup({ exchangeIndex: 2, held: ['HELDGRP1'], reads: [ok('HELDGRP1'), okOn('HELDGRP1', 3)], steps: [created('MADEGRP1'), created('MADEGRP2')] });
    await flush();
    s.keeper.onOrderRefused('HELDGRP1', 'not_found');
    await flush();
    expect(s.madeAt).toEqual([2]);
    expect(s.reports).toEqual([{ id: 'MADEGRP1', replaces: undefined }]);
    // the window is used: another not_found (no read) and an order_group_not_found right after keep the group
    s.keeper.onSaved('MADEGRP1');
    s.keeper.onOrderRefused('MADEGRP1', 'not_found');
    s.keeper.onOrderRefused('MADEGRP1', 'order_group_not_found');
    await flush();
    expect(s.getGroup).toHaveBeenCalledTimes(2);
    expect(s.createGroup).toHaveBeenCalledTimes(1);
    // a minute on it replaces again; the kept old group never shows in `replaces`
    s.clock.t += ORDER_REFUSAL_REPLACE_MIN_MS;
    s.keeper.onOrderRefused('MADEGRP1', 'order_group_not_found');
    await flush();
    expect(s.createGroup).toHaveBeenCalledTimes(2);
    expect(s.reports.at(-1)).toEqual({ id: 'MADEGRP2', replaces: ['MADEGRP1'] });
  });
});

describe('the group keeper: a trip while improvedbroccoli was closed, and the status (Kenning\'s decision 62)', () => {
  it('a live trip tells main "live", from the feed and from a refusal', () => {
    const feed = setup({ held: ['HELDGRP1'] });
    feed.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(feed.tripWhys).toEqual(['live']);
    const refusal = setup({ held: ['HELDGRP1'] });
    refusal.keeper.onOrderRefused('HELDGRP1', 'exceeded_order_group_contracts_limit');
    expect(refusal.tripWhys).toEqual(['live']);
  });

  it('tripWhileClosed trips, holds the group back, logs its line and tells "while-closed" again until a press is under way', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.onSaved('HELDGRP1');
    s.keeper.tripWhileClosed();
    expect(s.keeper.isTripped()).toBe(true);
    expect(s.keeper.orderGroupId()).toBeUndefined();
    expect(s.lines).toContain('order group: the group may have tripped while improvedbroccoli was closed; main is told to run a press');
    expect(s.tripWhys).toEqual(['while-closed']);
    s.fire(s.pending()[0]);
    expect(s.tripWhys).toEqual(['while-closed', 'while-closed']);
    s.stopping.set(true);
    expect(s.pending()).toEqual([]);
    expect(s.tripWhys).toHaveLength(2);
  });

  it('tripWhileClosed works with no group saved, and is a no-op when already tripped or stopped', async () => {
    const none = setup({ steps: [refused(0, 'no-trading-key')] });
    await flush();
    none.keeper.tripWhileClosed();
    expect(none.keeper.isTripped()).toBe(true);
    expect(none.tripWhys).toEqual(['while-closed']);

    const tripped = setup({ held: ['HELDGRP1'] });
    tripped.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    tripped.keeper.tripWhileClosed();
    expect(tripped.tripWhys).toEqual(['live']);
    expect(tripped.lines.some((l) => l.includes('while improvedbroccoli was closed'))).toBe(false);

    const stopped = setup({ held: ['HELDGRP1'] });
    stopped.keeper.stop();
    stopped.keeper.tripWhileClosed();
    expect(stopped.keeper.isTripped()).toBe(false);
    expect(stopped.tripWhys).toEqual([]);
  });

  it('a trip while closed ends with the press like any trip', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.keeper.tripWhileClosed();
    s.stopping.set(true);
    s.stopping.set(false);
    expect(s.keeper.isTripped()).toBe(false);
    expect(s.keeper.status()).toBe('live');
  });

  it('a group made in this run is live, and none while none is made', async () => {
    const s = setup({ steps: [refused(500, 'internal_error'), created('MADEGRP1')] });
    expect(s.keeper.status()).toBe('none');
    await flush();
    expect(s.keeper.status()).toBe('none'); // the make was refused; it is tried again later
    s.fire(s.pending()[0]);
    await flush();
    expect(s.keeper.status()).toBe('live');
    expect(s.statuses).toEqual(['live']);
  });

  it('a group reused at the start is checking, and the start read finding it does not make it live; a reset or created update does', async () => {
    const s = setup({ held: ['HELDGRP1'] });
    expect(s.keeper.status()).toBe('checking');
    await flush();
    expect(s.getGroup).toHaveBeenCalled();
    expect(s.keeper.status()).toBe('checking');
    s.keeper.onUpdate(upd('reset', 'OTHERGRP'));
    expect(s.keeper.status()).toBe('checking');
    s.keeper.onUpdate(upd('reset', 'HELDGRP1'));
    expect(s.keeper.status()).toBe('live');
    expect(s.statuses).toEqual(['live']);
    s.keeper.onUpdate(upd('created', 'HELDGRP1')); // no change, no call
    expect(s.statuses).toEqual(['live']);

    const made = setup({ held: ['HELDGRP2'] });
    made.keeper.onUpdate(upd('created', 'HELDGRP2'));
    expect(made.keeper.status()).toBe('live');
  });

  it('tripped while the trip is set, and live again once the press ends (main reset the groups)', async () => {
    const held = setup({ held: ['HELDGRP1'] });
    held.keeper.onUpdate(upd('triggered', 'HELDGRP1'));
    expect(held.keeper.status()).toBe('tripped');
    expect(held.statuses).toEqual(['tripped']);
    held.stopping.set(true); // main runs a press: still tripped, no change told
    held.stopping.set(false); // the press ends: main reset the groups first
    expect(held.keeper.status()).toBe('live');
    expect(held.statuses).toEqual(['tripped', 'live']);
  });

  it('a press under way makes it tripped without a trip, and stopping turning false makes it live', () => {
    const s = setup({ held: ['HELDGRP1'] });
    s.stopping.set(true);
    expect(s.keeper.isTripped()).toBe(false);
    expect(s.keeper.status()).toBe('tripped');
    s.stopping.set(false);
    expect(s.keeper.status()).toBe('live');
    expect(s.statuses).toEqual(['tripped', 'live']);
  });

  it('a group gone is none, then live once the new one is made; onStatus is told once per change', async () => {
    const s = setup({ held: ['HELDGRP1'], steps: [created('MADEGRP1')] });
    await flush();
    s.keeper.onUpdate(upd('deleted', 'HELDGRP1'));
    expect(s.statuses).toEqual(['none']);
    await flush();
    expect(s.keeper.status()).toBe('live');
    expect(s.statuses).toEqual(['none', 'live']);
  });

  it('a run that starts while stopping says tripped; a throwing onStatus harms nothing', async () => {
    const stoppingAtStart = setup({ held: ['HELDGRP1'], stopping: true });
    expect(stoppingAtStart.keeper.status()).toBe('tripped');
    const s = setup({ held: ['HELDGRP1'], throwOnStatus: true });
    s.keeper.onUpdate(upd('reset', 'HELDGRP1'));
    expect(s.keeper.status()).toBe('live');
    expect(s.lines).toContain('order group: the status could not be told');
  });
});
