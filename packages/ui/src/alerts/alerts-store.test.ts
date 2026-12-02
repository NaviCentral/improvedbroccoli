import { describe, expect, it, vi } from 'vitest';
import type { AccountView, KillSwitchState } from '@improvedbroccoli/protocol';
import { createAlertStore } from './alerts-store';

const view = (over: Partial<AccountView>): AccountView => ({
  account: 0, orders: [], elsewhere: [], elsewhereCount: 0, positions: [], ended: [], readAtMs: 1, balance: null, funding: null, day: null, ...over,
});
/** A press an order group's trip began, while it runs (decision 43, 63a). */
const tripping = (over: Partial<KillSwitchState> = {}): KillSwitchState => ({ stopping: true, waitingFor: 'triggers', cause: 'trip', ...over });
const TRIP = 'An order group tripped: improvedbroccoli cancelled its resting orders and reset the groups';
const WHILE_CLOSED = 'Fills while improvedbroccoli was closed may have tripped an order group: improvedbroccoli cancelled its resting orders and reset the groups';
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
    off.store.reportRefusal('t1', 'Refused: over the cap');
    off.store.ingestKillSwitch(tripping());
    expect(off.interrupt).not.toHaveBeenCalled();
    expect(off.store.getSnapshot().history).toHaveLength(2);
  });

  it('is asked for by a refusal, a trip (once, not on every state) and a stale feed (once), and not by an event closing', () => {
    const { store, interrupt, state } = setup();
    store.reportRefusal('t1', 'Refused: over the cap');
    store.ingestKillSwitch(tripping());
    store.ingestKillSwitch(tripping({ waitingFor: 'cancels' }));
    store.ingestFeed({ state: 'reconnecting', detail: '' });
    store.ingestFeed({ state: 'stopped', detail: '' });
    expect(interrupt).toHaveBeenCalledTimes(3);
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

  it('a trip found at start-up raises the while-closed text, a live one the usual text', () => {
    const closed = setup();
    closed.store.ingestKillSwitch(tripping({ cause: 'while-closed' }));
    expect(closed.store.getSnapshot().history[0]?.text).toBe(WHILE_CLOSED);
    const live = setup();
    live.store.ingestKillSwitch(tripping());
    expect(live.store.getSnapshot().history[0]?.text).toBe(TRIP);
  });

  it('does not mark a tab opened after the alert', () => {
    const { store } = setup();
    store.ingestKillSwitch(tripping());
    expect(store.marksOf('late')).toEqual({ activity: false, interrupt: false, stale: false });
  });

  it('a refusal marks its own tab', () => {
    const { store } = setup();
    store.marksOf('t1');
    store.marksOf('t2');
    store.reportRefusal('t2', 'Not placed');
    expect(store.marksOf('t2').interrupt).toBe(true);
    expect(store.marksOf('t1').interrupt).toBe(false);
  });
});

describe('a tripped order group (63a)', () => {
  const done = { atMs: 1_700_000_000_000, groupsReset: 2 };

  it('raises one interrupting, page-wide alert for a trip, however many states its press goes through', () => {
    const { store, interrupt } = setup();
    store.ingestKillSwitch({ stopping: false });
    store.ingestKillSwitch(tripping());
    store.ingestKillSwitch(tripping({ waitingFor: 'cancels' }));
    store.ingestKillSwitch(tripping({ waitingFor: 'resets' }));
    store.ingestKillSwitch({ stopping: false, cause: 'trip', done });
    const history = store.getSnapshot().history;
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ kind: 'trip', text: TRIP, tabId: null, everyTab: true, interrupt: true });
    expect(interrupt).toHaveBeenCalledTimes(1);
  });

  it('raises it for a trip first seen after its press ended (a window opened after the start-up check, say)', () => {
    const closed = setup();
    closed.store.ingestKillSwitch({ stopping: false, cause: 'while-closed', done });
    expect(closed.store.getSnapshot().history.map((a) => a.text)).toEqual([WHILE_CLOSED]);
    const live = setup();
    live.store.ingestKillSwitch({ stopping: false, cause: 'trip', done });
    expect(live.store.getSnapshot().history.map((a) => a.text)).toEqual([TRIP]);
  });

  it("raises nothing for the owner's press, running or ended", () => {
    const { store, interrupt } = setup();
    store.ingestKillSwitch({ stopping: true, waitingFor: 'triggers', cause: 'owner' });
    store.ingestKillSwitch({ stopping: true, waitingFor: 'cancels', cause: 'owner' });
    store.ingestKillSwitch({ stopping: false, cause: 'owner', done });
    expect(store.getSnapshot().history).toHaveLength(0);
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("raises nothing again when the owner presses after a trip, and raises a trip after the owner's press", () => {
    const { store } = setup();
    store.ingestKillSwitch(tripping());
    store.ingestKillSwitch({ stopping: false, cause: 'trip', done });
    store.ingestKillSwitch({ stopping: true, waitingFor: 'triggers', cause: 'owner', done });
    store.ingestKillSwitch({ stopping: false, cause: 'owner', done: { atMs: done.atMs + 60_000, groupsReset: 2 } });
    expect(store.getSnapshot().history.map((a) => a.text)).toEqual([TRIP]);
    store.ingestKillSwitch(tripping({ cause: 'while-closed' }));
    expect(store.getSnapshot().history.map((a) => a.text)).toEqual([WHILE_CLOSED, TRIP]);
  });

  it('raises it again for a second trip in a row: a runaway that trips each time its group is reset', () => {
    const { store, interrupt } = setup();
    store.ingestKillSwitch(tripping());
    store.ingestKillSwitch({ stopping: false, cause: 'trip', done });
    store.ingestKillSwitch(tripping({ done }));
    store.ingestKillSwitch(tripping({ waitingFor: 'resets', done }));
    store.ingestKillSwitch({ stopping: false, cause: 'trip', done: { atMs: done.atMs + 20_000, groupsReset: 2 } });
    expect(store.getSnapshot().history.map((a) => a.text)).toEqual([TRIP, TRIP]);
    expect(interrupt).toHaveBeenCalledTimes(2);
  });

  it('raises nothing for no press yet, no state, or a state with a cause this page does not know', () => {
    const { store } = setup();
    store.ingestKillSwitch({ stopping: false });
    store.ingestKillSwitch(null);
    store.ingestKillSwitch({ stopping: true, waitingFor: 'triggers', cause: 'TRIP' } as never);
    store.ingestKillSwitch({ latched: true, tripped: true } as never);
    expect(store.getSnapshot().history).toHaveLength(0);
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
    store.reportRefusal('t1', 'a');
    store.reportRefusal('t1', 'b');
    expect(store.getSnapshot().unread).toBe(2);
    store.markRead();
    expect(store.getSnapshot().unread).toBe(0);
    store.reportRefusal('t1', 'c');
    expect(store.getSnapshot().unread).toBe(1);
  });
});

describe("a perps alert (decision 50's 120a and decision 45)", () => {
  it.each([
    ['outside-subaccount', "A perps position of improvedbroccoli's is outside its subaccount: improvedbroccoli is closing it"],
    ['close-not-filling', "A close isn't filling: improvedbroccoli keeps trying"],
  ] as const)('raises one interrupting, page-wide alert for %s', (what, text) => {
    const { store, interrupt } = setup();
    store.reportTabMarkets('t1', ['KXA-1']);
    store.ingestPerpsAlert(what);
    const { history } = store.getSnapshot();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ kind: 'perps', text, interrupt: true, everyTab: true, tabId: null });
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(store.marksOf('t1')).toEqual({ activity: true, interrupt: true, stale: false });
  });
});
