import { describe, expect, it, vi } from 'vitest';
import type { AccountView } from '@improvedbroccoli/protocol';
import { createAlertStore } from './alerts-store';

const view = (over: Partial<AccountView>): AccountView => ({
  account: 0, orders: [], ordersCount: 0, positions: [], readAtMs: 1, balance: null, perpPositions: null, perpOrders: null, perpOrdersCount: null, perpEquity: null, ...over,
});
const held = (ticker: string, position: number) => ({ ticker, position, marketExposure: null });

function setup(options: { sounds?: boolean; stake?: string | null } = {}) {
  const state = { now: 1_000_000, sounds: options.sounds ?? true, stake: options.stake === undefined ? 'a position' : options.stake, focused: true };
  const interrupt = vi.fn();
  const store = createAlertStore({ now: () => state.now, interrupt, soundsOn: () => state.sounds, stakeOf: () => state.stake, hasFocus: () => state.focused });
  return { store, state, interrupt };
}

describe('a position that moved on a tab\'s market', () => {
  it('marks that tab with ● and no !, not another, with no sound; ● clears on viewing it', () => {
    const { store, interrupt } = setup();
    store.reportTabMarkets('t1', ['KXA-1']);
    store.reportTabMarkets('t2', ['KXB-1']);
    store.ingestAccount(view({ positions: [held('KXA-1', 100)] }));
    store.ingestAccount(view({ positions: [] }));
    expect(store.marksOf('t1')).toEqual({ activity: true, interrupt: false, stale: false });
    expect(store.marksOf('t2')).toEqual({ activity: false, interrupt: false, stale: false });
    expect(store.getSnapshot().history[0]).toMatchObject({ kind: 'position', interrupt: false, tabId: 't1' });
    expect(interrupt).not.toHaveBeenCalled();
    store.viewed('t1');
    expect(store.marksOf('t1')).toEqual({ activity: false, interrupt: false, stale: false });
    expect(store.getSnapshot().history).toHaveLength(1);
  });

  it('leaves no mark on the tab being looked at, but still raises it', () => {
    const { store } = setup();
    store.reportTabMarkets('t1', ['KXA-1']);
    store.setActiveTab('t1');
    store.ingestAccount(view({ positions: [] }));
    store.ingestAccount(view({ positions: [held('KXA-1', 100)] }));
    expect(store.marksOf('t1').activity).toBe(false);
    expect(store.getSnapshot().history).toHaveLength(1);
  });
});

describe('the window away', () => {
  it('leaves a mark on the active tab raised while the window has no focus, until the tab is viewed', () => {
    const { store, state } = setup();
    store.reportTabMarkets('t1', ['KXA-1']);
    store.setActiveTab('t1');
    store.ingestAccount(view({ positions: [] }));
    state.focused = false;
    store.ingestAccount(view({ positions: [held('KXA-1', 100)] }));
    expect(store.marksOf('t1')).toEqual({ activity: true, interrupt: false, stale: false });
    state.focused = true;
    store.viewed('t1');
    expect(store.marksOf('t1').activity).toBe(false);
  });
});

describe('the sound', () => {
  it('is asked for by a stale feed (once, not on every stale state), not at all with the setting off, and not by an event closing', () => {
    const { store, interrupt, state } = setup();
    store.ingestFeed({ state: 'reconnecting', detail: '' });
    store.ingestFeed({ state: 'stopped', detail: '' });
    expect(interrupt).toHaveBeenCalledTimes(1);
    interrupt.mockClear();
    store.reportCloseTs('t1', state.now + 60_000);
    expect(interrupt).not.toHaveBeenCalled();
    expect(store.getSnapshot().history[0]).toMatchObject({ kind: 'closing', interrupt: false });

    const off = setup({ sounds: false });
    off.store.ingestFeed({ state: 'reconnecting', detail: '' });
    expect(off.interrupt).not.toHaveBeenCalled();
    expect(off.store.getSnapshot().history).toHaveLength(1);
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

  it('a position change marks its own tab', () => {
    const { store } = setup();
    store.marksOf('t1');
    store.marksOf('t2');
    store.reportTabMarkets('t2', ['KXB-1']);
    store.ingestAccount(view({ positions: [] }));
    store.ingestAccount(view({ positions: [held('KXB-1', 100)] }));
    expect(store.marksOf('t2').activity).toBe(true);
    expect(store.marksOf('t1').activity).toBe(false);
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

describe("a detector's hits (decision 55, 173a)", () => {
  it('are quiet on their tab unless their detector interrupts, when one sound is asked for the batch', () => {
    const { store, interrupt } = setup();
    store.reportDetections('t1', [{ text: 'KXBTCPERP 15m: Bullish Engulfing', interrupt: false }]);
    expect(interrupt).not.toHaveBeenCalled();
    expect(store.getSnapshot().history[0]).toMatchObject({ kind: 'detection', tabId: 't1', interrupt: false, text: 'KXBTCPERP 15m: Bullish Engulfing' });
    expect(store.marksOf('t1').activity).toBe(true);
    store.reportDetections('t1', [
      { text: 'KXBTCPERP 15m: Hammer', interrupt: true },
      { text: 'KXBTCPERP 15m: Doji', interrupt: true },
    ]);
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().history.slice(0, 2).map((a) => a.interrupt)).toEqual([true, true]);
  });
});

describe('an alert on a drawing or a price that fired (decision 57, 179a)', () => {
  it('is quiet on its tab unless it interrupts, when one sound is asked for the batch', () => {
    const { store, interrupt } = setup();
    store.reportPriceAlerts('t1', [{ text: 'KXBTCPERP: Crossing up Horizontal line 125.5', interrupt: false }]);
    expect(interrupt).not.toHaveBeenCalled();
    expect(store.getSnapshot().history[0]).toMatchObject({ kind: 'priceAlert', tabId: 't1', interrupt: false, text: 'KXBTCPERP: Crossing up Horizontal line 125.5' });
    store.reportPriceAlerts('t1', [{ text: 'KXBTCPERP: Less than 120', interrupt: true }]);
    expect(interrupt).toHaveBeenCalledTimes(1);
  });
});
