import { describe, expect, it, vi } from 'vitest';
import { forgetTab, reportStake, reportSummary, reportTabName, stakeOf, subscribeTabs, summaryOf, tabNameOf } from './tab-registry';

describe('the tab registry', () => {
  it('says the first stake in the order unknown, orders, position, legs, ticket', () => {
    reportStake('a', 'ticket', 'a typed ticket');
    expect(stakeOf('a')).toBe('a typed ticket');
    reportStake('a', 'legs', 'payoff legs');
    expect(stakeOf('a')).toBe('payoff legs');
    reportStake('a', 'position', 'a position');
    reportStake('a', 'orders', 'a resting order');
    expect(stakeOf('a')).toBe('a resting order');
    reportStake('a', 'unknown', 'an order whose outcome is unknown');
    expect(stakeOf('a')).toBe('an order whose outcome is unknown');
    reportStake('a', 'unknown', null);
    reportStake('a', 'orders', null);
    expect(stakeOf('a')).toBe('a position');
    for (const p of ['position', 'legs', 'ticket'] as const) reportStake('a', p, null);
    expect(stakeOf('a')).toBeNull();
  });

  it('keeps the ticket and the account apart on an unknown order: one clearing its report leaves the other', () => {
    reportStake('e', 'unknown', 'an order whose outcome is unknown');
    reportStake('e', 'unknown-order', null);
    expect(stakeOf('e')).toBe('an order whose outcome is unknown');
    reportStake('e', 'unknown', null);
    reportStake('e', 'unknown-order', 'an order whose outcome is unknown');
    reportStake('e', 'unknown', null);
    expect(stakeOf('e')).toBe('an order whose outcome is unknown');
    reportStake('e', 'unknown-order', null);
    expect(stakeOf('e')).toBeNull();
  });

  it('keeps each tab apart, and forgets a closed tab', () => {
    reportStake('b', 'orders', 'a resting order');
    reportSummary('b', { yes: 0, no: 2, pnlMicro: 1_300_000, stale: false });
    expect(stakeOf('c')).toBeNull();
    expect(summaryOf('b')).toEqual({ yes: 0, no: 2, pnlMicro: 1_300_000, stale: false });
    forgetTab('b');
    expect(stakeOf('b')).toBeNull();
    expect(summaryOf('b')).toBeUndefined();
  });

  it('keeps an event’s title and its markets’ labels for the tab’s words, and tells listeners only of a change', () => {
    const l = vi.fn();
    const off = subscribeTabs(l);
    reportTabName('n', 'Highest temperature in X?', [{ ticker: 'X-A', label: '49° to 50°' }]);
    reportTabName('n', 'Highest temperature in X?', [{ ticker: 'X-A', label: '49° to 50°' }]);
    off();
    expect(l).toHaveBeenCalledTimes(1);
    expect(tabNameOf('n')).toEqual({ title: 'Highest temperature in X?', labels: { 'X-A': '49° to 50°' } });
    forgetTab('n');
    expect(tabNameOf('n')).toBeUndefined();
  });

  it('tells listeners of a change, and not of a repeat of the same report', () => {
    const l = vi.fn();
    const off = subscribeTabs(l);
    reportStake('d', 'position', 'a position');
    reportStake('d', 'position', 'a position');
    reportSummary('d', { yes: 1, no: 0, pnlMicro: null, stale: true });
    reportSummary('d', { yes: 1, no: 0, pnlMicro: null, stale: true });
    expect(l).toHaveBeenCalledTimes(2);
    off();
    reportStake('d', 'position', null);
    expect(l).toHaveBeenCalledTimes(2);
  });
});
