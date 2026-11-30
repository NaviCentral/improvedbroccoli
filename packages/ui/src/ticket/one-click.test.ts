import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyOneClickStops,
  armOneClick,
  disarmOneClick,
  oneClickArmed,
  oneClickBlocks,
  oneClickStops,
  oneClickStopsFromStatus,
  resetOneClickForTests,
  setOneClickBlocks,
  subscribeOneClick,
  subscribeOneClickBlocks,
  type OneClickBlock,
} from './one-click';

const CLEAR = { latched: false, tripped: false, locked: false, productionOn: true, coreReady: true };
const BLOCKS: OneClickBlock[] = ['latched', 'tripped', 'locked', 'production-off', 'core-not-ready'];

beforeEach(() => resetOneClickForTests());

describe('one-click', () => {
  it('starts disarmed, arms with no stops, and disarms', () => {
    expect(oneClickArmed()).toBe(false);
    expect(armOneClick([])).toBe(true);
    expect(oneClickArmed()).toBe(true);
    disarmOneClick();
    expect(oneClickArmed()).toBe(false);
  });

  it.each([
    ['latched', { latched: true }, 'latched'],
    ['latch unknown', { latched: null }, 'latched'],
    ['tripped', { tripped: true }, 'tripped'],
    ['trip unknown', { tripped: null }, 'tripped'],
    ['locked', { locked: true }, 'locked'],
    ['lock unknown', { locked: null }, 'locked'],
    ['production off', { productionOn: false }, 'production-off'],
    ['production unknown', { productionOn: null }, 'production-off'],
    ['core not ready', { coreReady: false }, 'core-not-ready'],
    ['core unknown', { coreReady: null }, 'core-not-ready'],
    ['latch undefined', { latched: undefined as unknown as null }, 'latched'],
    ['core undefined', { coreReady: undefined as unknown as null }, 'core-not-ready'],
  ] as const)('maps %s to its stop', (_name, change, block) => {
    expect(oneClickStops({ ...CLEAR, ...change })).toEqual([block]);
  });

  it('finds no stop when every stop is clear, and every stop when nothing is known', () => {
    expect(oneClickStops(CLEAR)).toEqual([]);
    expect(oneClickStops({ latched: null, tripped: null, locked: null, productionOn: null, coreReady: null })).toEqual(BLOCKS);
  });

  it.each(BLOCKS)('refuses to arm under %s, and disarms if it was armed', (block) => {
    expect(armOneClick([block])).toBe(false);
    expect(oneClickArmed()).toBe(false);
    armOneClick([]);
    expect(armOneClick([block])).toBe(false);
    expect(oneClickArmed()).toBe(false);
  });

  it('refuses to arm, and disarms, when the stops are not a list', () => {
    expect(armOneClick(undefined as never)).toBe(false);
    armOneClick([]);
    applyOneClickStops(undefined as never);
    expect(oneClickArmed()).toBe(false);
  });

  it.each(BLOCKS)('disarms when %s applies', (block) => {
    armOneClick([]);
    applyOneClickStops([block]);
    expect(oneClickArmed()).toBe(false);
  });

  it('never arms when the stops clear: the owner must press again', () => {
    applyOneClickStops([]);
    expect(oneClickArmed()).toBe(false);
    armOneClick([]);
    applyOneClickStops(['locked']);
    applyOneClickStops([]);
    expect(oneClickArmed()).toBe(false);
    armOneClick([]);
    applyOneClickStops([]);
    expect(oneClickArmed()).toBe(true);
  });
});

describe('the stops from the states the status line follows', () => {
  const ks = { latched: false, saving: false, triggerPending: false, rearming: false };
  const og = { shards: [{ exchangeIndex: 0, state: 'live' as const }, { exchangeIndex: 2, state: 'none' as const }] };
  const ALL_CLEAR = { killSwitch: ks, orderGroups: og, tradingLock: { locked: false, saving: false }, productionOrders: { on: true, saving: false }, coreState: 'ready' as const };
  type Status = Parameters<typeof oneClickStopsFromStatus>[0];

  it('finds no stop when every state is plainly clear, and every stop when none is known', () => {
    expect(oneClickStopsFromStatus(ALL_CLEAR)).toEqual([]);
    expect(oneClickStopsFromStatus({ killSwitch: null, orderGroups: null, tradingLock: null, productionOrders: null, coreState: null })).toEqual(BLOCKS);
  });

  it('finds no order-group stop when every shard is live or has no group', () => {
    const shards = [
      { exchangeIndex: 0, state: 'live' as const },
      { exchangeIndex: 2, state: 'none' as const },
      { exchangeIndex: 3, state: 'live' as const },
    ];
    expect(oneClickStopsFromStatus({ ...ALL_CLEAR, orderGroups: { shards } })).toEqual([]);
    expect(oneClickStopsFromStatus({ ...ALL_CLEAR, orderGroups: { shards: [{ exchangeIndex: 0, state: 'none' }] } })).toEqual([]);
  });

  it.each([
    ['latched', { killSwitch: { ...ks, latched: true } }, ['latched']],
    ['a pending trigger', { killSwitch: { ...ks, triggerPending: true } }, ['latched']],
    ['a latch not a boolean', { killSwitch: { ...ks, latched: 'no' as never } }, ['latched']],
    ['the kill switch unknown', { killSwitch: null }, ['latched']],
    ['a trip on the latch', { killSwitch: { ...ks, latched: true, tripped: true } }, ['latched', 'tripped']],
    ['a shard tripped', { orderGroups: { shards: [{ exchangeIndex: 3, state: 'tripped' as const }] } }, ['tripped']],
    ['a shard still checking', { orderGroups: { shards: [{ exchangeIndex: 0, state: 'live' as const }, { exchangeIndex: 2, state: 'checking' as const }] } }, ['tripped']],
    ['no shards at all', { orderGroups: { shards: [] } }, ['tripped']],
    ['a shard state not known', { orderGroups: { shards: [{ exchangeIndex: 0, state: 'live' as const }, { exchangeIndex: 3, state: 'paused' as never }] } }, ['tripped']],
    ['a shard that is not one', { orderGroups: { shards: [{ exchangeIndex: 0, state: 'live' as const }, null as never] } }, ['tripped']],
    ['the order groups unknown', { orderGroups: null }, ['tripped']],
    ['the order groups malformed', { orderGroups: { shards: 'x' } as never }, ['tripped']],
    ['locked', { tradingLock: { locked: true, saving: false } }, ['locked']],
    ['a lock not a boolean', { tradingLock: { locked: 'no', saving: false } as never }, ['locked']],
    ['the lock unknown', { tradingLock: null }, ['locked']],
    ['production orders off', { productionOrders: { on: false, saving: false } }, ['production-off']],
    ['production orders not a boolean', { productionOrders: { on: 1, saving: false } as never }, ['production-off']],
    ['production orders unknown', { productionOrders: null }, ['production-off']],
    ['the core restarting', { coreState: 'restarting' as const }, ['core-not-ready']],
    ['the core starting', { coreState: 'starting' as const }, ['core-not-ready']],
    ['the core unknown', { coreState: null }, ['core-not-ready']],
  ] as [string, Partial<Status>, OneClickBlock[]][])('maps %s to its stop', (_name, change, blocks) => {
    expect(oneClickStopsFromStatus({ ...ALL_CLEAR, ...change })).toEqual(blocks);
  });
});

describe('the stops as the app last saw them', () => {
  it('start as every stop, so arming from them is refused until the app has told', () => {
    expect(oneClickBlocks()).toEqual(BLOCKS);
    expect(armOneClick(oneClickBlocks())).toBe(false);
  });

  it('report the list set, the same list until it changes', () => {
    setOneClickBlocks(['locked', 'core-not-ready']);
    expect(oneClickBlocks()).toEqual(['locked', 'core-not-ready']);
    const first = oneClickBlocks();
    setOneClickBlocks(['locked', 'core-not-ready']);
    expect(oneClickBlocks()).toBe(first);
    setOneClickBlocks([]);
    expect(oneClickBlocks()).toEqual([]);
  });

  it('are a copy, so a later change to the list given does not reach them', () => {
    const given: OneClickBlock[] = ['tripped'];
    setOneClickBlocks(given);
    given.length = 0;
    expect(oneClickBlocks()).toEqual(['tripped']);
  });

  it('count as every stop when the list is not one, and disarm', () => {
    setOneClickBlocks([]);
    armOneClick([]);
    setOneClickBlocks(undefined as never);
    expect(oneClickBlocks()).toEqual(BLOCKS);
    expect(oneClickArmed()).toBe(false);
  });

  it.each(BLOCKS)('disarm when %s is set', (block) => {
    setOneClickBlocks([]);
    armOneClick(oneClickBlocks());
    expect(oneClickArmed()).toBe(true);
    setOneClickBlocks([block]);
    expect(oneClickArmed()).toBe(false);
  });

  it('never arm: clearing every stop leaves it disarmed, and an armed one-click stays armed', () => {
    setOneClickBlocks([]);
    expect(oneClickArmed()).toBe(false);
    setOneClickBlocks(['latched']);
    setOneClickBlocks([]);
    expect(oneClickArmed()).toBe(false);
    armOneClick(oneClickBlocks());
    setOneClickBlocks([]);
    expect(oneClickArmed()).toBe(true);
  });

  it('are disarmed before their listeners hear of a stop', () => {
    setOneClickBlocks([]);
    armOneClick([]);
    const seen: boolean[] = [];
    subscribeOneClickBlocks(() => seen.push(oneClickArmed()));
    setOneClickBlocks(['locked']);
    expect(seen).toEqual([false]);
  });

  it('tell their listeners once per change, not on the same list, and not once unsubscribed', () => {
    const heard = vi.fn();
    const off = subscribeOneClickBlocks(heard);
    setOneClickBlocks(BLOCKS);
    expect(heard).toHaveBeenCalledTimes(0);
    setOneClickBlocks(['locked']);
    setOneClickBlocks(['locked']);
    expect(heard).toHaveBeenCalledTimes(1);
    setOneClickBlocks([]);
    expect(heard).toHaveBeenCalledTimes(2);
    off();
    setOneClickBlocks(['tripped']);
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('tell every listener when one throws', () => {
    const after = vi.fn();
    subscribeOneClickBlocks(() => {
      throw new Error('a listener failed');
    });
    subscribeOneClickBlocks(after);
    setOneClickBlocks([]);
    expect(after).toHaveBeenCalledTimes(1);
    expect(oneClickBlocks()).toEqual([]);
  });

  it('are not the armed state: the armed listeners hear only arming and disarming', () => {
    const armedHeard = vi.fn();
    subscribeOneClick(armedHeard);
    setOneClickBlocks(['locked']);
    setOneClickBlocks([]);
    expect(armedHeard).toHaveBeenCalledTimes(0);
  });

  it('go back to every stop, with no listeners, at the reset', () => {
    const heard = vi.fn();
    subscribeOneClickBlocks(heard);
    setOneClickBlocks([]);
    resetOneClickForTests();
    expect(oneClickBlocks()).toEqual(BLOCKS);
    setOneClickBlocks([]);
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe('one-click is never saved', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('touches neither localStorage nor sessionStorage, from loading to the last call', async () => {
    const touched: string[] = [];
    const watched = (name: string): Storage =>
      new Proxy({} as Storage, {
        get: (_t, key) => {
          touched.push(`${name}.${String(key)}`);
          return () => null;
        },
        set: (_t, key) => {
          touched.push(`${name}.${String(key)}=`);
          return true;
        },
      });
    vi.stubGlobal('localStorage', watched('localStorage'));
    vi.stubGlobal('sessionStorage', watched('sessionStorage'));
    vi.resetModules();
    const m = await import('./one-click');
    const off = m.subscribeOneClick(() => {});
    m.armOneClick([]);
    m.applyOneClickStops(['tripped']);
    m.armOneClick([]);
    m.disarmOneClick();
    m.oneClickStops(CLEAR);
    m.setOneClickBlocks([]);
    m.oneClickBlocks();
    off();
    m.resetOneClickForTests();
    expect(touched).toEqual([]);
  });
});

describe('one-click listeners', () => {
  it('are told once per change and not on a no-op', () => {
    const heard = vi.fn();
    subscribeOneClick(heard);
    disarmOneClick();
    applyOneClickStops(['locked']);
    applyOneClickStops([]);
    armOneClick(['latched']);
    expect(heard).toHaveBeenCalledTimes(0);
    armOneClick([]);
    armOneClick([]);
    applyOneClickStops([]);
    expect(heard).toHaveBeenCalledTimes(1);
    applyOneClickStops(['core-not-ready']);
    disarmOneClick();
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('stop being told once unsubscribed', () => {
    const heard = vi.fn();
    const off = subscribeOneClick(heard);
    armOneClick([]);
    off();
    disarmOneClick();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('are all told when one throws', () => {
    const before = vi.fn();
    const after = vi.fn();
    subscribeOneClick(before);
    subscribeOneClick(() => {
      throw new Error('a listener failed');
    });
    subscribeOneClick(after);
    expect(armOneClick([])).toBe(true);
    expect(before).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(oneClickArmed()).toBe(true);
  });

  it('are dropped by the reset, which leaves it disarmed', () => {
    const heard = vi.fn();
    subscribeOneClick(heard);
    armOneClick([]);
    resetOneClickForTests();
    expect(oneClickArmed()).toBe(false);
    armOneClick([]);
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
