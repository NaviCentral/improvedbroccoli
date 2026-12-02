import { describe, expect, it, vi } from 'vitest';
import type { AccountView } from '@improvedbroccoli/protocol';
import { createAlertStore } from './alerts-store';

const view = (over: Partial<AccountView>): AccountView => ({
  account: 0, orders: [], elsewhere: [], elsewhereCount: 0, positions: [], ended: [], readAtMs: 1, balance: null, ...over,
});
const fill = (ticker: string, endedAtMs: number) => ({ ticker, side: 'yes' as const, action: 'buy' as const, price: 4200, count: 100, how: 'filled' as const, endedAtMs });

function setup(options: { sounds?: boolean; stake?: string | null } = {}) {
  const state = { now: 1_000_000, sounds: options.sounds ?? true, stake: options.stake === undefined ? 'a position' : options.stake, focused: true };
  const interrupt = vi.fn();
  const store = createAlertStore({ now: () => state.now, interrupt, soundsOn: () => state.sounds, stakeOf: () => state.stake, hasFocus: () => state.focused });
  return { store, state, interrupt };
}

describe('a fill on a tab\'s market', () => {
  it('marks that tab with ● and !, not another, and ! clears on viewing it', () => {
    const { store, interrupt } = setup();
    store.reportTabMarkets('t1', ['KXA-1']);
    store.reportTabMarkets('t2', ['KXB-1']);
    store.ingestAccount(view({ ended: [] }));
    store.ingestAccount(view({ ended: [fill('KXA-1', 5)] }));
    expect(store.marksOf('t1')).toEqual({ activity: true, interrupt: true, stale: false });
    expect(store.marksOf('t2')).toEqual({ activity: false, interrupt: false, stale: false });
    expect(interrupt).toHaveBeenCalledTimes(1);
    store.viewed('t1');
    expect(store.marksOf('t1')).toEqual({ activity: false, interrupt: false, stale: false });
    expect(store.getSnapshot().history).toHaveLength(1);
  });

  it('leaves no mark on the tab being looked at, but still raises it', () => {
    const { store } = setup();
    store.reportTabMarkets('t1', ['KXA-1']);
    store.setActiveTab('t1');
    store.ingestAccount(view({ ended: [] }));
    store.ingestAccount(view({ ended: [fill('KXA-1', 5)] }));
    expect(store.marksOf('t1').activity).toBe(false);
    expect(store.getSnapshot().history).toHaveLength(1);
  });
});

describe('a position that moved with no fill', () => {
  it('is a quiet mark and history line, with no sound and no !', () => {
    const { store, interrupt } = setup();
    store.reportTabMarkets('t1', ['KXA-1']);
    store.ingestAccount(view({ positions: [{ ticker: 'KXA-1', position: 100, marketExposure: null }] }));
    store.ingestAccount(view({ positions: [] }));
    expect(store.marksOf('t1')).toEqual({ activity: true, interrupt: false, stale: false });
    expect(store.getSnapshot().history[0]).toMatchObject({ kind: 'position', interrupt: false });
    expect(interrupt).not.toHaveBeenCalled();
  });
});

describe('the window away', () => {
  it('leaves a mark on the active tab raised while the window has no focus, until the tab is viewed', () => {
    const { store, state } = setup();
    store.reportTabMarkets('t1', ['KXA-1']);
    store.setActiveTab('t1');
    store.ingestAccount(view({ ended: [] }));
    state.focused = false;
    store.ingestAccount(view({ ended: [fill('KXA-1', 5)] }));
    expect(store.marksOf('t1')).toEqual({ activity: true, interrupt: true, stale: false });
    state.focused = true;
    store.viewed('t1');
    expect(store.marksOf('t1').activity).toBe(false);
  });
});

describe('the sound', () => {
  it('is asked for once per batch of interrupting alerts, and not at all with the setting off', () => {
    const on = setup();
    on.store.ingestAccount(view({ ended: [] }));
    on.store.ingestAccount(view({ ended: [fill('KXA-1', 5), fill('KXB-1', 6)] }));
    expect(on.interrupt).toHaveBeenCalledTimes(1);
    expect(on.store.getSnapshot().history).toHaveLength(2);

    const off = setup({ sounds: false });
    off.store.ingestAccount(view({ ended: [] }));
    off.store.ingestFeed({ state: 'reconnecting', detail: '' });
    off.store.ingestAccount(view({ ended: [fill('KXA-1', 5)] }));
    expect(off.interrupt).not.toHaveBeenCalled();
    expect(off.store.getSnapshot().history).toHaveLength(2);
  });

  it('is asked for by a stale feed (once, not on every stale state), and not by an event closing', () => {
    const { store, interrupt, state } = setup();
    store.ingestFeed({ state: 'reconnecting', detail: '' });
    store.ingestFeed({ state: 'stopped', detail: '' });
    expect(interrupt).toHaveBeenCalledTimes(1);
    interrupt.mockClear();
    store.reportCloseTs('t1', state.now + 60_000);
    expect(interrupt).not.toHaveBeenCalled();
    expect(store.getSnapshot().history[0]).toMatchObject({ kind: 'closing', interrupt: false });
  });
});

describe('the marks', () => {
  it('shows ⚠ on every tab while the feed is stale and drops it when the feed is back, leaving the ! until viewed', () => {
    const { store } = setup();
    store.marksOf('t1');
    store.ingestFeed({ state: 'reconnecting', detail: '' });
    expect(store.marksOf('t1')).toEqual({ activity: true, interrupt: true, stale: true });
    store.ingestFeed({ state: 'live', detail: '' });
    expect(store.marksOf('t1')).toEqual({ activity: true, interrupt: true, stale: false });
    store.viewed('t1');
    expect(store.marksOf('t1').interrupt).toBe(false);
  });

  it('does not mark a tab opened after the alert', () => {
    const { store } = setup();
    store.ingestFeed({ state: 'reconnecting', detail: '' });
    store.ingestFeed({ state: 'live', detail: '' });
    expect(store.marksOf('late')).toEqual({ activity: false, interrupt: false, stale: false });
  });

  it('a fill marks its own tab', () => {
    const { store } = setup();
    store.marksOf('t1');
    store.marksOf('t2');
    store.reportTabMarkets('t2', ['KXB-1']);
    store.ingestAccount(view({ ended: [] }));
    store.ingestAccount(view({ ended: [fill('KXB-1', 5)] }));
    expect(store.marksOf('t2').interrupt).toBe(true);
    expect(store.marksOf('t1').interrupt).toBe(false);
  });
});

describe('an event closing', () => {
  it('raises once, within 15 minutes, only while something is at stake', () => {
    const { store, state } = setup({ stake: null });
    store.reportTabMarkets('t1', ['KXA-1'], 'KXA');
    store.reportCloseTs('t1', state.now + 10 * 60_000);
    expect(store.getSnapshot().history).toHaveLength(0);
    state.stake = 'a resting order';
    store.tick();
    store.tick();
    expect(store.getSnapshot().history).toHaveLength(1);
    expect(store.getSnapshot().history[0]?.text).toBe('KXA closes in 10 min with a resting order at stake');
    expect(store.marksOf('t1')).toEqual({ activity: true, interrupt: false, stale: false });
  });

  it('does not raise for a close more than 15 minutes away', () => {
    const { store, state } = setup();
    store.reportCloseTs('t1', state.now + 16 * 60_000);
    expect(store.getSnapshot().history).toHaveLength(0);
  });
});

describe('the unread count', () => {
  it('counts what was raised since the history was opened', () => {
    const { store } = setup();
    store.reportFavorite('a');
    store.reportFavorite('b');
    expect(store.getSnapshot().unread).toBe(2);
    store.markRead();
    expect(store.getSnapshot().unread).toBe(0);
    store.reportFavorite('c');
    expect(store.getSnapshot().unread).toBe(1);
  });
});
