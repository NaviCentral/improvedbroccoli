import { describe, expect, it } from 'vitest';
import type { AccountEndedOrder, AccountView, KillSwitchState } from '@improvedbroccoli/protocol';
import { CLOSING_WITHIN_MS, HISTORY_MAX, NO_BASELINE, closingSoon, diffAccount, feedStale, interrupts, marksFrom, perpsAlertOf, pushHistory, tripText, tripped, type Alert, type AlertKind } from './alerts-model';

const view = (over: Partial<AccountView>): AccountView => ({
  account: 0, orders: [], elsewhere: [], elsewhereCount: 0, positions: [], ended: [], readAtMs: 1, balance: null, funding: null, day: null, ...over,
});
const ended = (over: Partial<AccountEndedOrder> = {}): AccountEndedOrder => ({
  ticker: 'KXA-1', side: 'yes', action: 'buy', price: 4200, count: 500, how: 'filled', endedAtMs: 1000, ...over,
});

describe('what interrupts (rule 8)', () => {
  it('interrupts for fills, refusals, trips and stale feeds; an event closing is a quiet mark', () => {
    const kinds: AlertKind[] = ['fill', 'refusal', 'trip', 'stale', 'closing', 'position'];
    expect(kinds.map(interrupts)).toEqual([true, true, true, true, false, false]);
  });
});

describe('what raises', () => {
  const TRIP = 'An order group tripped: improvedbroccoli cancelled its resting orders and reset the groups';
  const WHILE_CLOSED = 'Fills while improvedbroccoli was closed may have tripped an order group: improvedbroccoli cancelled its resting orders and reset the groups';
  const ks = (over: Partial<KillSwitchState>): KillSwitchState => ({ stopping: false, ...over });

  it('a tripped order group is a press whose cause is exactly trip or while-closed, while it runs or after it ended', () => {
    for (const cause of ['trip', 'while-closed'] as const) {
      expect(tripped(ks({ stopping: true, waitingFor: 'triggers', cause })), cause).toBe(true);
      expect(tripped(ks({ stopping: true, waitingFor: 'resets', cause })), cause).toBe(true);
      expect(tripped(ks({ stopping: false, cause, done: { atMs: 1_700_000_000_000, groupsReset: 2 } })), cause).toBe(true);
    }
  });

  it("an owner's press, a state with no press yet and one this page can't read are no trip", () => {
    expect(tripped(ks({ stopping: true, waitingFor: 'cancels', cause: 'owner' }))).toBe(false);
    expect(tripped(ks({ cause: 'owner', done: { atMs: 1_700_000_000_000, groupsReset: 2 } }))).toBe(false);
    expect(tripped(ks({}))).toBe(false);
    expect(tripped(null)).toBe(false);
    expect(tripped('trip' as never)).toBe(false);
    for (const cause of ['TRIP', 'tripped', 'closed', 'while closed', '', null, true, 1, {}]) {
      expect(tripped({ stopping: true, cause } as never), String(cause)).toBe(false);
    }
    // A latch-era state (a main from before decision 43) says no cause.
    expect(tripped({ latched: true, tripped: true } as never)).toBe(false);
    expect(tripped({ latched: true, tripped: true, trippedWhy: 'while-closed' } as never)).toBe(false);
  });

  it('the trip alert says fills while closed only for a cause of while-closed', () => {
    expect(tripText(ks({ stopping: true, waitingFor: 'triggers', cause: 'while-closed' }))).toBe(WHILE_CLOSED);
    expect(tripText(ks({ cause: 'while-closed', done: { atMs: 1_700_000_000_000, groupsReset: 1 } }))).toBe(WHILE_CLOSED);
    expect(tripText(ks({ stopping: true, waitingFor: 'triggers', cause: 'trip' }))).toBe(TRIP);
    expect(tripText(ks({ cause: 'trip', done: { atMs: 1_700_000_000_000, groupsReset: 1 } }))).toBe(TRIP);
    expect(tripText(null)).toBe(TRIP);
  });

  it('a feed is stale once it was running and stopped, reconnects or is refused; connecting, no key and silence raise nothing', () => {
    const f = (state: string) => feedStale({ state, detail: '' });
    expect(['reconnecting', 'stopped', 'auth-failed'].map(f)).toEqual([true, true, true]);
    expect(['live', 'connecting', 'no-key'].map(f)).toEqual([false, false, false]);
    expect(feedStale(null)).toBe(false);
  });

  it('an event closing is within 15 minutes only while the close is ahead', () => {
    const now = 1_000_000;
    expect(closingSoon(now + CLOSING_WITHIN_MS, now)).toBe(true);
    expect(closingSoon(now + CLOSING_WITHIN_MS + 1, now)).toBe(false);
    expect(closingSoon(now, now)).toBe(false);
    expect(closingSoon(now - 1, now)).toBe(false);
    expect(closingSoon(null, now)).toBe(false);
  });

  it('the first read of the account is a baseline and raises nothing', () => {
    const r = diffAccount(NO_BASELINE, view({ ended: [ended()], positions: [{ ticker: 'KXA-1', position: 500, marketExposure: null }] }));
    expect(r.events).toEqual([]);
  });

  it('a new filled ended order is a fill; a cancelled one and one already seen are not', () => {
    const first = diffAccount(NO_BASELINE, view({ ended: [ended({ endedAtMs: 1 })] }));
    const r = diffAccount(first.baseline, view({ ended: [ended({ endedAtMs: 2, count: 250 }), ended({ how: 'canceled', endedAtMs: 3 }), ended({ endedAtMs: 1 })] }));
    expect(r.events).toEqual([{ ticker: 'KXA-1', kind: 'fill', text: 'KXA-1: Bought YES 2.5 at 42¢' }]);
    expect(diffAccount(r.baseline, view({ ended: [ended({ endedAtMs: 2, count: 250 })] })).events).toEqual([]);
  });

  it('a position change with no filled order is a quiet position mark, once per ticker', () => {
    const first = diffAccount(NO_BASELINE, view({ positions: [{ ticker: 'KXA-1', position: 100, marketExposure: null }] }));
    const r = diffAccount(first.baseline, view({ positions: [{ ticker: 'KXA-1', position: -300, marketExposure: null }] }));
    expect(r.events).toEqual([{ ticker: 'KXA-1', kind: 'position', text: 'KXA-1: position YES 1 to NO 3' }]);
    const gone = diffAccount(r.baseline, view({ positions: [] }));
    expect(gone.events[0]?.text).toBe('KXA-1: position NO 3 to none');
  });

  it('a position change in a market where an order rested is a fill (a part fill), in the view before or this one', () => {
    const order = { orderKey: 'k1', ticker: 'KXA-1', side: 'yes' as const, action: 'buy' as const, price: 4200, count: 500, state: 'resting' };
    const first = diffAccount(NO_BASELINE, view({ orders: [order], positions: [] }));
    const part = diffAccount(first.baseline, view({ orders: [order], positions: [{ ticker: 'KXA-1', position: 200, marketExposure: null }] }));
    expect(part.events).toEqual([{ ticker: 'KXA-1', kind: 'fill', text: 'KXA-1: position none to YES 2' }]);
    // The rest of it filled and the order left the list in the same view: it rested in the view before.
    const rest = diffAccount(part.baseline, view({ orders: [], ended: null, positions: [{ ticker: 'KXA-1', position: 500, marketExposure: null }] }));
    expect(rest.events.map((e) => e.kind)).toEqual(['fill']);
    // Later, with no order resting there, the settlement is quiet.
    const settled = diffAccount(rest.baseline, view({ orders: [], ended: null, positions: [] }));
    expect(settled.events.map((e) => e.kind)).toEqual(['position']);
    // An order placed elsewhere counts as resting too.
    const other = { ticker: 'KXB-1', side: 'no' as const, action: 'buy' as const, price: 5000, count: 100, state: 'resting' };
    const b0 = diffAccount(NO_BASELINE, view({ elsewhere: [other], elsewhereCount: 1, positions: [] }));
    expect(diffAccount(b0.baseline, view({ elsewhere: [other], elsewhereCount: 1, positions: [{ ticker: 'KXB-1', position: -100, marketExposure: null }] })).events.map((e) => e.kind)).toEqual(['fill']);
  });

  it('a filled order and the position it moved make one event, and an unreadable list keeps what was known', () => {
    const first = diffAccount(NO_BASELINE, view({ ended: [], positions: [] }));
    const r = diffAccount(first.baseline, view({ ended: [ended()], positions: [{ ticker: 'KXA-1', position: 500, marketExposure: null }] }));
    expect(r.events).toHaveLength(1);
    const unreadable = diffAccount(r.baseline, view({ ended: null, positions: null }));
    expect(unreadable.events).toEqual([]);
    expect(diffAccount(unreadable.baseline, view({ ended: [ended()], positions: [{ ticker: 'KXA-1', position: 500, marketExposure: null }] })).events).toEqual([]);
  });
});

describe('the marks', () => {
  const base = { tabActivity: 0, tabInterrupt: 0, everyActivity: 0, everyInterrupt: 0, viewedAt: 0, stale: false };
  it('● and ! show for alerts after the last view, and not for older ones', () => {
    expect(marksFrom({ ...base, tabActivity: 3, tabInterrupt: 3, viewedAt: 2 })).toEqual({ activity: true, interrupt: true, stale: false });
    expect(marksFrom({ ...base, tabActivity: 3, tabInterrupt: 3, viewedAt: 3 })).toEqual({ activity: false, interrupt: false, stale: false });
  });
  it('a quiet alert leaves ● and no !, and a page-wide alert marks every tab', () => {
    expect(marksFrom({ ...base, tabActivity: 4 })).toMatchObject({ activity: true, interrupt: false });
    expect(marksFrom({ ...base, everyActivity: 5, everyInterrupt: 5 })).toMatchObject({ activity: true, interrupt: true });
  });
  it('⚠ shows exactly while the feed is stale, whatever was viewed', () => {
    expect(marksFrom({ ...base, viewedAt: 9, stale: true }).stale).toBe(true);
    expect(marksFrom({ ...base, viewedAt: 9, stale: false }).stale).toBe(false);
  });
});

describe('the history', () => {
  const alert = (id: number): Alert => ({ id, kind: 'fill', text: `a${id}`, tabId: null, everyTab: false, interrupt: true, atMs: id });
  it('is newest first and keeps the last 100', () => {
    let h: Alert[] = [];
    for (let i = 1; i <= HISTORY_MAX + 5; i++) h = pushHistory(h, alert(i));
    expect(h).toHaveLength(HISTORY_MAX);
    expect(h[0]?.id).toBe(HISTORY_MAX + 5);
    expect(h[HISTORY_MAX - 1]?.id).toBe(6);
  });
});

describe('the perps alert push', () => {
  it('reads only a no-id perps-alert with one of its two words', () => {
    expect(perpsAlertOf({ type: 'perps-alert', what: 'outside-subaccount' })).toBe('outside-subaccount');
    expect(perpsAlertOf({ type: 'perps-alert', what: 'close-not-filling' })).toBe('close-not-filling');
    expect(perpsAlertOf({ type: 'perps-alert', what: 'other' })).toBeNull();
    expect(perpsAlertOf({ type: 'perps-alert', id: 3, what: 'outside-subaccount' })).toBeNull();
    expect(perpsAlertOf({ type: 'feed', state: 'live', detail: '' })).toBeNull();
    expect(perpsAlertOf(null)).toBeNull();
  });
  it('interrupts', () => {
    expect(interrupts('perps')).toBe(true);
  });
});
