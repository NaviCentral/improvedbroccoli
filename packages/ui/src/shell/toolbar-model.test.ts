import { describe, expect, it } from 'vitest';
import { enterLabel, initialWorkspace, pick } from '../workspace/workspace-model';
import { contractsWords, dollars, eventRowWords, eventWords, openOrders, pnlWords, summaryWords } from './toolbar-model';

describe('the toolbar summary', () => {
  it('says the open orders, and the day’s cost of its cap', () => {
    expect(summaryWords(3, { costMicro: 4_100_000, capMicro: 10_000_000 })).toEqual({ orders: 'orders 3', day: 'day $4.10 of $10' });
    expect(summaryWords(0, { costMicro: 0, capMicro: 25_500_000 })).toEqual({ orders: 'orders 0', day: 'day $0.00 of $25.50' });
  });

  it('counts improvedbroccoli’s open orders and those placed elsewhere, and nothing when the orders aren’t read', () => {
    expect(openOrders([{}, {}], 3)).toBe(5);
    expect(openOrders([], 0)).toBe(0);
    expect(openOrders([{}], undefined)).toBe(1);
    expect(openOrders([{}], -2)).toBe(1);
    expect(openOrders(null, 4)).toBeNull();
    expect(openOrders(undefined, 4)).toBeNull();
  });

  it('shows — for what isn’t known, never a zero', () => {
    expect(summaryWords(null, null)).toEqual({ orders: 'orders —', day: 'day —' });
  });

  it('rounds the day’s cost up to the cent and its cap down, so neither flatters', () => {
    expect(dollars(1_234_567)).toBe('$1.24');
    expect(dollars(999_999)).toBe('$1.00');
    expect(summaryWords(0, { costMicro: 4_100_001, capMicro: 10_999_999 }).day).toBe('day $4.11 of $10.99');
  });
});

describe('the field’s Enter label', () => {
  const none = (): string | null => null;
  it('says what Enter will do, from the workspace model', () => {
    let ws = initialWorkspace(null);
    expect(enterLabel(ws, { eventTicker: 'KXA' }, 'replace', false, none)).toBe('↵ new tab');
    ws = pick(ws, { eventTicker: 'KXA', market: null }, 'replace', false, none).ws;
    expect(enterLabel(ws, { eventTicker: 'KXA' }, 'replace', false, none)).toBe('↵ goes to open tab');
    expect(enterLabel(ws, { eventTicker: 'KXB' }, 'replace', false, none)).toBe('↵ replaces tab');
    expect(enterLabel(ws, { eventTicker: 'KXB' }, 'replace', true, none)).toBe('↵ new tab');
    expect(enterLabel(ws, { eventTicker: 'KXB' }, 'replace', false, () => 'a resting order')).toBe('↵ new tab (this tab has a resting order)');
  });
});

describe('a tab’s label', () => {
  it('shows the position signed and the P&L in dollars, and nothing for what isn’t there', () => {
    expect(contractsWords(2, 0)).toBe('+2');
    expect(contractsWords(0, 1)).toBe('−1');
    expect(contractsWords(0, 0)).toBe('');
    expect(contractsWords(null, null)).toBe('');
    expect(pnlWords(1_300_000)).toBe('+$1.30');
    expect(pnlWords(-400_000)).toBe('−$0.40');
    expect(pnlWords(null)).toBe('');
  });

  it('shows YES and NO apart when both are held, never their net', () => {
    expect(contractsWords(2, 2)).toBe('YES 2 · NO 2');
    expect(contractsWords(1.5, 1)).toBe('YES 1.5 · NO 1');
  });

  it('rounds a gain down and a loss up, so the P&L never reads better than it is', () => {
    expect(pnlWords(259_999)).toBe('+$0.25');
    expect(pnlWords(-250_001)).toBe('−$0.26');
  });

  it('puts an event’s title in short words: no "?", no year, the daily temperature shortest, and nothing for an unknown title', () => {
    expect(eventWords('Highest temperature in New York City on Nov 25, 2026?')).toBe('High temp New York City, Nov 25');
    expect(eventWords('Lowest temperature in Chicago on Dec 1, 2026?')).toBe('Low temp Chicago, Dec 1');
    expect(eventWords('CPI year over year in 2026?')).toBe('CPI year over year in 2026');
    expect(eventWords(null)).toBe('');
    expect(eventRowWords('Highest temperature in Austin on Nov 26, 2026?', 'KXHIGHAUS-26NOV26')).toBe('High temp Austin, Nov 26');
    expect(eventRowWords(null, 'KXHIGHAUS-26NOV26')).toBe('KXHIGHAUS-26NOV26');
  });
});
