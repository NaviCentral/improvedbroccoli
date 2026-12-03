import { describe, expect, it } from 'vitest';
import type { AccountView } from '@improvedbroccoli/protocol';
import { CLOSING_WITHIN_MS, HISTORY_MAX, NO_BASELINE, closingSoon, diffAccount, feedStale, interrupts, marksFrom, pushHistory, type Alert, type AlertKind } from './alerts-model';

const view = (over: Partial<AccountView>): AccountView => ({
  account: 0, orders: [], ordersCount: 0, positions: [], readAtMs: 1, balance: null, perpPositions: null, perpOrders: null, perpOrdersCount: null, perpEquity: null, ...over,
});

describe('what interrupts (rule 8)', () => {
  it('interrupts for a stale feed; an event closing, a position and a favorite are quiet marks', () => {
    const kinds: AlertKind[] = ['stale', 'closing', 'position', 'favorite'];
    expect(kinds.map(interrupts)).toEqual([true, false, false, false]);
  });
});

describe('what raises', () => {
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
    const r = diffAccount(NO_BASELINE, view({ positions: [{ ticker: 'KXA-1', position: 500, marketExposure: null }] }));
    expect(r.events).toEqual([]);
  });

  it('a position change is a quiet position mark, once per ticker', () => {
    const first = diffAccount(NO_BASELINE, view({ positions: [{ ticker: 'KXA-1', position: 100, marketExposure: null }] }));
    const r = diffAccount(first.baseline, view({ positions: [{ ticker: 'KXA-1', position: -300, marketExposure: null }] }));
    expect(r.events).toEqual([{ ticker: 'KXA-1', kind: 'position', text: 'KXA-1: position YES 1 to NO 3' }]);
    const gone = diffAccount(r.baseline, view({ positions: [] }));
    expect(gone.events).toEqual([{ ticker: 'KXA-1', kind: 'position', text: 'KXA-1: position NO 3 to none' }]);
    expect(diffAccount(gone.baseline, view({ positions: [] })).events).toEqual([]);
  });

  it('an unreadable list keeps what was known, and the same positions read again raise nothing', () => {
    const first = diffAccount(NO_BASELINE, view({ positions: [] }));
    const r = diffAccount(first.baseline, view({ positions: [{ ticker: 'KXA-1', position: 500, marketExposure: null }] }));
    expect(r.events).toHaveLength(1);
    const unreadable = diffAccount(r.baseline, view({ positions: null }));
    expect(unreadable.events).toEqual([]);
    expect(diffAccount(unreadable.baseline, view({ positions: [{ ticker: 'KXA-1', position: 500, marketExposure: null }] })).events).toEqual([]);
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
  const alert = (id: number): Alert => ({ id, kind: 'stale', text: `a${id}`, tabId: null, everyTab: true, interrupt: true, atMs: id });
  it('is newest first and keeps the last 100', () => {
    let h: Alert[] = [];
    for (let i = 1; i <= HISTORY_MAX + 5; i++) h = pushHistory(h, alert(i));
    expect(h).toHaveLength(HISTORY_MAX);
    expect(h[0]?.id).toBe(HISTORY_MAX + 5);
    expect(h[HISTORY_MAX - 1]?.id).toBe(6);
  });
});
