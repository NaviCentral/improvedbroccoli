import { describe, expect, it, vi } from 'vitest';
import { createStoppingState, stoppingView } from '../gateway/stopping-state';
import type { OrderClient } from '../kalshi/orders';
import type { PrivateGroupUpdate } from '../live/private-messages';
import type { createGroupKeeper, GroupKeeper, GroupKeeperOptions } from './group-keeper';
import type { OrderGroupShardState } from '@improvedbroccoli/protocol';
import { createGroupKeepers, ORDER_GROUP_EXCHANGE_INDEXES, type GroupKeepersOptions } from './group-keepers';

interface Fake {
  keeper: GroupKeeper;
  opts: GroupKeeperOptions;
  id: string | undefined;
  trip: boolean;
  throwing: boolean;
  state: OrderGroupShardState;
  calls: string[];
}

function setup(over: Partial<GroupKeepersOptions> = {}) {
  const fakes = new Map<number, Fake>();
  const lines: string[] = [];
  const reports: Array<[string, number, string[] | undefined]> = [];
  const createKeeper = ((opts: GroupKeeperOptions): GroupKeeper => {
    const f = { id: undefined as string | undefined, trip: false, throwing: false, state: 'checking', calls: [] as string[] } as Fake;
    const rec = (name: string) => (): void => {
      f.calls.push(name);
      if (f.throwing) throw new Error('boom');
    };
    f.opts = opts;
    f.keeper = {
      orderGroupId: () => {
        if (f.throwing) throw new Error('boom');
        return f.id;
      },
      isTripped: () => {
        if (f.throwing) throw new Error('boom');
        return f.trip;
      },
      onSaved: rec('onSaved'),
      onUpdate: rec('onUpdate'),
      onOrderRefused: rec('onOrderRefused'),
      keysChanged: rec('keysChanged'),
      capsChanged: rec('capsChanged'),
      tripWhileClosed: rec('tripWhileClosed'),
      status: () => {
        if (f.throwing) throw new Error('boom');
        return f.state;
      },
      stop: rec('stop'),
    };
    fakes.set(opts.exchangeIndex, f);
    return f.keeper;
  }) as typeof createGroupKeeper;
  const keepers = createGroupKeepers({
    orders: {} as Pick<OrderClient, 'createGroup' | 'getGroup' | 'updateGroupLimit'>,
    stopping: stoppingView(createStoppingState(false)),
    held: [],
    heldIndexes: undefined,
    report: (id, index, replaces) => reports.push([id, index, replaces]),
    tripped: () => undefined,
    log: (l) => lines.push(l),
    createKeeper,
    ...over,
  });
  return { keepers, fakes, lines, reports };
}

const heldOf = (fakes: Map<number, Fake>, i: number): unknown => fakes.get(i)?.opts.held;

describe('createGroupKeepers', () => {
  it('keeps the indexes 0, 2 and 3, frozen', () => {
    expect(ORDER_GROUP_EXCHANGE_INDEXES).toEqual([0, 2, 3]);
    expect(Object.isFrozen(ORDER_GROUP_EXCHANGE_INDEXES)).toBe(true);
  });

  it('makes one slot per index, each with its own index, and forwards each slot tripped with its why', () => {
    const tripped = vi.fn();
    const { fakes } = setup({ tripped });
    expect([...fakes.keys()]).toEqual([0, 2, 3]);
    fakes.get(2)!.opts.tripped('live');
    fakes.get(3)!.opts.tripped('while-closed');
    expect(tripped.mock.calls).toEqual([['live'], ['while-closed']]);
  });

  it('forwards onStatus from every slot', () => {
    const onStatus = vi.fn();
    const { fakes } = setup({ onStatus });
    for (const i of [0, 2, 3]) fakes.get(i)!.opts.onStatus?.();
    expect(onStatus).toHaveBeenCalledTimes(3);
  });

  it('answers each index status in the order 0, 2, 3, and checking for a slot that throws', () => {
    const { keepers, fakes } = setup();
    fakes.get(0)!.state = 'live';
    fakes.get(2)!.state = 'tripped';
    fakes.get(3)!.throwing = true;
    expect(keepers.statuses!()).toEqual([
      { exchangeIndex: 0, state: 'live' },
      { exchangeIndex: 2, state: 'tripped' },
      { exchangeIndex: 3, state: 'checking' },
    ]);
  });

  it('routes tripWhileClosed to that index slot only, answering true; an index with no slot gets one line and answers false', () => {
    const { keepers, fakes, lines } = setup();
    expect(keepers.tripWhileClosed!(2)).toBe(true);
    expect(fakes.get(2)!.calls).toEqual(['tripWhileClosed']);
    expect(fakes.get(0)!.calls).toEqual([]);
    expect(fakes.get(3)!.calls).toEqual([]);
    expect(keepers.tripWhileClosed!(1)).toBe(false);
    expect(lines).toEqual(['order groups: a trip while closed was named for an exchange index with no slot']);
    fakes.get(3)!.throwing = true;
    expect(keepers.tripWhileClosed!(3)).toBe(false);
    expect(lines.at(-1)).toBe('order groups: a group keeper threw (index 3)');
  });

  it('answers false to tripWhileClosed for an index whose slot could not be made: no slot took the trip, so the core tells main itself', () => {
    const { keepers, lines } = setup({
      createKeeper: (() => {
        throw new Error('make');
      }) as unknown as typeof createGroupKeeper,
    });
    expect(keepers.isTripped()).toBe(false);
    for (const i of [0, 2, 3]) expect(keepers.tripWhileClosed!(i)).toBe(false);
    expect(lines.filter((l) => l.includes('could not be made'))).toHaveLength(3);
    expect(lines.at(-1)).toBe('order groups: a trip while closed was named for an exchange index with no slot');
  });

  it('makes a slot per index of `indexes`', () => {
    const { fakes } = setup({ indexes: [3, 7] });
    expect([...fakes.keys()]).toEqual([3, 7]);
  });

  it('answers the group of the index asked for, and undefined for an index with no slot', () => {
    const { keepers, fakes } = setup();
    fakes.get(0)!.id = 'g0';
    fakes.get(2)!.id = 'g2';
    expect(keepers.orderGroupId(0)).toBe('g0');
    expect(keepers.orderGroupId(2)).toBe('g2');
    expect(keepers.orderGroupId(3)).toBeUndefined();
    expect(keepers.orderGroupId(1)).toBeUndefined();
    expect(keepers.orderGroupId(-1)).toBeUndefined();
  });

  it('answers undefined for a slot that throws, and still lists the others', () => {
    const { keepers, fakes } = setup();
    fakes.get(0)!.id = 'g0';
    fakes.get(3)!.id = 'g3';
    fakes.get(0)!.throwing = true;
    expect(keepers.orderGroupId(0)).toBeUndefined();
    expect(keepers.orderGroupIds()).toEqual(['g3']);
  });

  it('logs a slot that throws once per slot until it answers again, with its index', () => {
    const { keepers, fakes, lines } = setup();
    fakes.get(2)!.throwing = true;
    keepers.orderGroupIds();
    keepers.orderGroupIds();
    const threw = (): string[] => lines.filter((l) => l.includes('a group keeper threw'));
    expect(threw()).toEqual(['order groups: a group keeper threw (index 2)']);
    fakes.get(2)!.throwing = false;
    keepers.orderGroupIds();
    fakes.get(2)!.throwing = true;
    keepers.orderGroupIds();
    expect(threw()).toHaveLength(2);
  });

  it("ends each slot's log lines with its index", () => {
    const { fakes, lines } = setup();
    fakes.get(0)!.opts.log('order group: x');
    fakes.get(3)!.opts.log('order group: y');
    expect(lines).toEqual(['order group: x (index 0)', 'order group: y (index 3)']);
  });

  it("lists every slot's group", () => {
    const { keepers, fakes } = setup();
    expect(keepers.orderGroupIds()).toEqual([]);
    fakes.get(0)!.id = 'g0';
    fakes.get(3)!.id = 'g3';
    expect(keepers.orderGroupIds()).toEqual(['g0', 'g3']);
  });

  it('is tripped when any slot is', () => {
    const { keepers, fakes } = setup();
    expect(keepers.isTripped()).toBe(false);
    fakes.get(2)!.trip = true;
    expect(keepers.isTripped()).toBe(true);
  });

  it('is tripped when a slot throws', () => {
    const { keepers, fakes } = setup();
    fakes.get(3)!.throwing = true;
    expect(keepers.isTripped()).toBe(true);
  });

  it('fans every call out to every slot, even when one throws', () => {
    const { keepers, fakes } = setup();
    fakes.get(0)!.throwing = true;
    keepers.onSaved('g');
    keepers.onUpdate({ orderGroupId: 'g', eventType: 'triggered' } as PrivateGroupUpdate);
    keepers.onOrderRefused('g', 'x');
    keepers.keysChanged();
    keepers.capsChanged();
    keepers.stop();
    const all = ['onSaved', 'onUpdate', 'onOrderRefused', 'keysChanged', 'capsChanged', 'stop'];
    for (const i of [0, 2, 3]) expect(fakes.get(i)!.calls).toEqual(all);
  });

  it("reports with the slot's index", () => {
    const { fakes, reports } = setup();
    fakes.get(2)!.opts.report('g2', ['old']);
    fakes.get(3)!.opts.report('g3');
    expect(reports).toEqual([
      ['g2', 2, ['old']],
      ['g3', 3, undefined],
    ]);
  });

  it('splits the held groups by their index, oldest first', () => {
    const { fakes, lines } = setup({ held: ['a', 'b', 'c', 'd'], heldIndexes: { a: 0, b: 3, c: 0, d: 2 } });
    expect(heldOf(fakes, 0)).toEqual(['a', 'c']);
    expect(heldOf(fakes, 2)).toEqual(['d']);
    expect(heldOf(fakes, 3)).toEqual(['b']);
    expect(lines).toEqual([]);
  });

  it('puts every held group on index 0 only when the map is absent', () => {
    const { fakes, lines } = setup({ held: ['a', 'b'], heldIndexes: undefined });
    expect(heldOf(fakes, 0)).toEqual(['a', 'b']);
    expect(heldOf(fakes, 2)).toEqual([]);
    expect(heldOf(fakes, 3)).toEqual([]);
    expect(lines).toEqual([]);
  });

  it.each([null, 'x', 5, ['a']])('gives every held group to no slot, logged once, when the map is present but malformed (%j)', (map) => {
    const { fakes, lines } = setup({ held: ['a', 'b'], heldIndexes: map });
    for (const i of [0, 2, 3]) expect(heldOf(fakes, i)).toEqual([]);
    expect(lines.filter((l) => l.includes('no valid index'))).toHaveLength(1);
  });

  it('gives a group to no slot, and logs it, when a present map has no valid index for it', () => {
    const bad: unknown[] = [-1, 1.5, '2', null, 1001, NaN, {}];
    for (const v of bad) {
      const { fakes, lines } = setup({ held: ['a', 'b'], heldIndexes: { a: v, b: 2 } });
      expect(heldOf(fakes, 0)).toEqual([]);
      expect(heldOf(fakes, 2)).toEqual(['b']);
      expect(lines.some((l) => l.includes('no valid index'))).toBe(true);
    }
  });

  it('gives a group to no slot when the map does not name it, or names an index with no slot', () => {
    const { fakes, lines } = setup({ held: ['a', 'b', 'c'], heldIndexes: { a: 0, c: 1 } });
    expect(heldOf(fakes, 0)).toEqual(['a']);
    expect(heldOf(fakes, 2)).toEqual([]);
    expect(heldOf(fakes, 3)).toEqual([]);
    expect(lines.some((l) => l.includes('no valid index or no slot'))).toBe(true);
  });

  it("never reads an index from the map's prototype", () => {
    const { fakes } = setup({ held: ['__proto__', 'constructor'], heldIndexes: {} });
    for (const i of [0, 2, 3]) expect(heldOf(fakes, i)).toEqual([]);
  });

  it('counts held as none, logged once, when it is not a list', () => {
    const { fakes, lines } = setup({ held: 'nope' });
    for (const i of [0, 2, 3]) expect(heldOf(fakes, i)).toEqual([]);
    expect(lines.filter((l) => l.includes('could not be read'))).toHaveLength(1);
  });

  it('works with real keepers: held groups by index, limits naming each index, and a trip in one slot leaves the others working', async () => {
    const updateGroupLimit = vi.fn(async (_id: string, _limit: number, _index: number) => ({ kind: 'done' as const }));
    const orders = {
      createGroup: vi.fn(async () => ({ kind: 'created' as const, orderGroupId: 'MADE' })),
      getGroup: vi.fn(async (orderGroupId: string) => ({ kind: 'ok' as const, group: { orderGroupId, contractsLimit: 300 } })),
      updateGroupLimit,
    } as unknown as Pick<OrderClient, 'createGroup' | 'getGroup' | 'updateGroupLimit'>;
    let lifted = false;
    const keepers = createGroupKeepers({
      orders,
      capsLifted: () => lifted,
      stopping: stoppingView(createStoppingState(false)),
      held: ['a', 'b', 'c'],
      heldIndexes: { a: 0, b: 2, c: 3 },
      report: () => undefined,
      tripped: () => undefined,
      log: () => undefined,
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(keepers.orderGroupId(0)).toBe('a');
    expect(keepers.orderGroupId(2)).toBe('b');
    expect(keepers.orderGroupId(3)).toBe('c');
    expect(orders.createGroup).not.toHaveBeenCalled();
    lifted = true;
    keepers.capsChanged();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(updateGroupLimit.mock.calls.map(([id, , index]) => [id, index])).toEqual([['a', 0], ['b', 2], ['c', 3]]);
    keepers.onUpdate({ orderGroupId: 'b', eventType: 'triggered' } as PrivateGroupUpdate);
    expect(keepers.orderGroupId(0)).toBe('a');
    expect(keepers.orderGroupId(2)).toBeUndefined();
    expect(keepers.orderGroupId(3)).toBe('c');
    expect(keepers.isTripped()).toBe(true);
    keepers.stop();
  });

  it('stops every slot, and survives a log that throws and a keeper maker that throws', () => {
    const { keepers, fakes } = setup({
      log: () => {
        throw new Error('log');
      },
    });
    keepers.stop();
    for (const i of [0, 2, 3]) expect(fakes.get(i)!.calls).toEqual(['stop']);
    const made = setup({
      createKeeper: (() => {
        throw new Error('make');
      }) as unknown as typeof createGroupKeeper,
    });
    expect(made.keepers.orderGroupId(0)).toBeUndefined();
    expect(made.keepers.isTripped()).toBe(false);
  });
});
