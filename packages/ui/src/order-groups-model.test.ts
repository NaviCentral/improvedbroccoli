import { describe, expect, it, vi } from 'vitest';
import type { OrderGroupStatus, OrderGroupStatusApi } from '@improvedbroccoli/protocol';
import { followOrderGroups, orderGroupChips, usableOrderGroups } from './order-groups-model';

const status = (...states: [number, OrderGroupStatus['shards'][number]['state']][]): OrderGroupStatus => ({
  shards: states.map(([exchangeIndex, state]) => ({ exchangeIndex, state })),
});

describe('orderGroupChips', () => {
  it('shows one chip per shard 0, 2 and 3, in that order, with the tone of its state', () => {
    const chips = orderGroupChips(status([3, 'checking'], [0, 'tripped'], [2, 'live']));
    expect(chips.map((c) => [c.label, c.state, c.tone])).toEqual([
      ['G0', 'tripped', 'bad'],
      ['G2', 'live', 'ok'],
      ['G3', 'checking', 'wait'],
    ]);
    expect(chips[0]?.title).toBe('Order group on shard 0: tripped (it runs the kill switch’s press, which resets it)');
    expect(chips[1]?.title).toBe('Order group on shard 2: live');
    expect(chips[2]?.title).toBe('Order group on shard 3: being checked after the start');
  });

  it('shows none as grey', () => {
    const chip = orderGroupChips(status([0, 'none']))[0];
    expect(chip).toMatchObject({ tone: 'off', title: 'Order group on shard 0: none yet' });
  });

  it('shows a missing shard, a null status and a malformed one as amber and not known yet', () => {
    for (const s of [null, status([0, 'live']), { shards: 'x' } as unknown as OrderGroupStatus]) {
      const chips = orderGroupChips(s);
      expect(chips.map((c) => c.label)).toEqual(['G0', 'G2', 'G3']);
      expect(chips.slice(s !== null && Array.isArray(s.shards) ? 1 : 0).every((c) => c.tone === 'wait' && c.title.endsWith('not known yet'))).toBe(true);
    }
  });
});

describe('usableOrderGroups', () => {
  it('accepts an object with state and onState functions and nothing else', () => {
    const api = { state: async () => null, onState: () => () => undefined };
    expect(usableOrderGroups(api)).toBe(api);
    for (const bad of [undefined, null, 'x', {}, { state: async () => null }, { state: 1, onState: 2 }]) expect(usableOrderGroups(bad)).toBeUndefined();
  });
});

describe('followOrderGroups', () => {
  it('shows what main reads and what it then sends, and stops listening', async () => {
    let send: (s: OrderGroupStatus | null) => void = () => undefined;
    const off = vi.fn();
    const api: OrderGroupStatusApi = {
      state: async () => status([0, 'live']),
      onState: (l) => {
        send = l;
        return off;
      },
    };
    const seen: (OrderGroupStatus | null)[] = [];
    const f = followOrderGroups(api, (s) => seen.push(s));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    send(status([0, 'tripped']));
    expect(seen[1]).toEqual(status([0, 'tripped']));
    send(null);
    expect(seen[2]).toBeNull();
    expect(orderGroupChips(seen[2] ?? null).map((c) => c.state)).toEqual(['unknown', 'unknown', 'unknown']);
    f.stop();
    expect(off).toHaveBeenCalled();
  });
});
