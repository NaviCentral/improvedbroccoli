import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyOneClickStops,
  armOneClick,
  disarmOneClick,
  oneClickArmed,
  oneClickBlocks,
  oneClickChip,
  oneClickStops,
  oneClickStopsFromStatus,
  resetOneClickForTests,
  setOneClickBlocks,
  subscribeOneClick,
  subscribeOneClickBlocks,
  type OneClickBlock,
} from './one-click';

const CLEAR = { stopping: false, tripped: false, locked: false, coreReady: true };
const BLOCKS: OneClickBlock[] = ['stopping', 'tripped', 'locked', 'core-not-ready'];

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
    ['stopping', { stopping: true }, 'stopping'],
    ['stopping unknown', { stopping: null }, 'stopping'],
    ['tripped', { tripped: true }, 'tripped'],
    ['trip unknown', { tripped: null }, 'tripped'],
    ['locked', { locked: true }, 'locked'],
    ['lock unknown', { locked: null }, 'locked'],
    ['core not ready', { coreReady: false }, 'core-not-ready'],
    ['core unknown', { coreReady: null }, 'core-not-ready'],
    ['stopping undefined', { stopping: undefined as unknown as null }, 'stopping'],
    ['core undefined', { coreReady: undefined as unknown as null }, 'core-not-ready'],
  ] as const)('maps %s to its stop', (_name, change, block) => {
    expect(oneClickStops({ ...CLEAR, ...change })).toEqual([block]);
  });

  it('finds no stop when every stop is clear, and every stop when nothing is known', () => {
    expect(oneClickStops(CLEAR)).toEqual([]);
    expect(oneClickStops({ stopping: null, tripped: null, locked: null, coreReady: null })).toEqual(BLOCKS);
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
  const ks = { stopping: false };
  const og = { shards: [{ exchangeIndex: 0, state: 'live' as const }, { exchangeIndex: 2, state: 'none' as const }] };
  const ALL_CLEAR = { killSwitch: ks, orderGroups: og, tradingLock: { locked: false, saving: false }, coreState: 'ready' as const };
  type Status = Parameters<typeof oneClickStopsFromStatus>[0];

  it('finds no stop when every state is plainly clear, and every stop when none is known', () => {
    expect(oneClickStopsFromStatus(ALL_CLEAR)).toEqual([]);
    expect(oneClickStopsFromStatus({ killSwitch: null, orderGroups: null, tradingLock: null, coreState: null })).toEqual(BLOCKS);
  });

  it('finds no kill switch stop once a press has ended, whatever it was for: trading goes on (decisions 41 and 43)', () => {
    for (const cause of ['owner', 'trip', 'while-closed'] as const) {
      const after = { stopping: false, cause, done: { atMs: 1_700_000_000_000, groupsReset: 3 }, hotkey: 'registered' as const };
      expect(oneClickStopsFromStatus({ ...ALL_CLEAR, killSwitch: after }), cause).toEqual([]);
    }
  });

  it('reads only `stopping`: the old latch fields neither block nor clear it', () => {
    const old = { latched: true, tripped: true, triggerPending: true, rearming: true };
    expect(oneClickStopsFromStatus({ ...ALL_CLEAR, killSwitch: { ...old, stopping: false } as never })).toEqual([]);
    expect(oneClickStopsFromStatus({ ...ALL_CLEAR, killSwitch: { latched: false, tripped: false } as never })).toEqual(['stopping']);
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
    ['a press under way', { killSwitch: { stopping: true, waitingFor: 'cancels' as const, cause: 'owner' as const } }, ['stopping']],
    ['a press for a trip under way', { killSwitch: { stopping: true, waitingFor: 'triggers' as const, cause: 'trip' as const } }, ['stopping']],
    ['a stopping not a boolean', { killSwitch: { stopping: 'no' as never } }, ['stopping']],
    ['a stopping absent', { killSwitch: {} as never }, ['stopping']],
    ['the kill switch unknown', { killSwitch: null }, ['stopping']],
    ['the kill switch malformed', { killSwitch: 'x' as never }, ['stopping']],
    ['a press under way while a shard is tripped', { killSwitch: { stopping: true }, orderGroups: { shards: [{ exchangeIndex: 0, state: 'tripped' as const }] } }, ['stopping', 'tripped']],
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
    ['the core restarting', { coreState: 'restarting' as const }, ['core-not-ready']],
    ['the core starting', { coreState: 'starting' as const }, ['core-not-ready']],
    ['the core unknown', { coreState: null }, ['core-not-ready']],
  ] as [string, Partial<Status>, OneClickBlock[]][])('maps %s to its stop', (_name, change, blocks) => {
    expect(oneClickStopsFromStatus({ ...ALL_CLEAR, ...change })).toEqual(blocks);
  });
});

describe("the toolbar chip's words", () => {
  it('says One-click is blocked while a press of the kill switch is under way, in the new words, with no latch', () => {
    expect(oneClickChip(false, ['stopping'])).toEqual({ blocked: true, title: 'One-click is blocked: the kill switch is stopping' });
    expect(oneClickChip(false, BLOCKS).title).toBe(
      'One-click is blocked: the kill switch is stopping; an order group is tripped or not checked yet; trading is locked; the core is not ready',
    );
    expect(oneClickChip(false, BLOCKS).title).not.toMatch(/latch/i);
  });

  it('is blocked when the stops are unknown or not a list, and names a stop it has no words for as unknown', () => {
    expect(oneClickChip(false, undefined as never)).toEqual({ blocked: true, title: 'One-click is blocked: its stops are unknown' });
    expect(oneClickChip(false, ['latched' as never])).toEqual({ blocked: true, title: 'One-click is blocked: a stop is unknown' });
    expect(oneClickChip(false, ['toString' as never]).title).toBe('One-click is blocked: a stop is unknown');
  });

  it('is never blocked while armed, so it can be disarmed; off with no stop, it offers to arm', () => {
    expect(oneClickChip(true, ['stopping'])).toEqual({ blocked: false, title: 'One-click is armed: a click on the chart places at once; press to disarm' });
    expect(oneClickChip(false, [])).toEqual({ blocked: false, title: 'One-click is off: a click on the chart fills the ticket; press to arm' });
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
    setOneClickBlocks(['stopping']);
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
    armOneClick(['stopping']);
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
