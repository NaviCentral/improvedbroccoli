import { describe, expect, it } from 'vitest';
import { centsOf, creditsLine, dollarsText, exactTitle, interestAmount, interestTypedLine, moneyText, openLine, problemsSummary, signOf } from './year-model';

describe('the interest typed in', () => {
  it('takes dollars and cents, with one "$" and commas dropped, and empty as clearing it', () => {
    const ok = (text: string) => interestAmount(text);
    expect(ok('12.34')).toEqual({ ok: true, amount: '12.34' });
    expect(ok(' $1,234.5 ')).toEqual({ ok: true, amount: '1234.5' });
    expect(ok('12')).toEqual({ ok: true, amount: '12' });
    expect(ok('  ')).toEqual({ ok: true, amount: null });
    expect(ok('$')).toEqual({ ok: true, amount: null });
  });

  it('refuses anything else, sending nothing', () => {
    for (const text of ['12.345', '-1', '$$5', '1e3', 'abc', '1234567890', '.5', '12.', '12,34', '1,2,3', ',']) expect(interestAmount(text)).toEqual({ ok: false });
  });
});

describe('the year of figures in words', () => {
  it('writes money with commas, the sign kept, and with a dollar sign after it', () => {
    expect(moneyText('1234567.89')).toBe('1,234,567.89');
    expect(moneyText('-3.00')).toBe('-3.00');
    expect(moneyText('0.012345')).toBe('0.01');
    expect(['116001.234567', '0.005', '-0.005', '-0.004', '9.995', '12'].map(centsOf)).toEqual(['116001.23', '0.01', '-0.01', '0.00', '10.00', '12.00']);
    expect([exactTitle('116001.234567'), exactTitle('1100.50')]).toEqual(['116,001.234567', undefined]);
    expect(moneyText('-1234.5')).toBe('-1,234.50');
    expect(dollarsText('1234.56')).toBe('$1,234.56');
    expect(dollarsText('-3.00')).toBe('-$3.00');
    expect(signOf('-3.00')).toBe('loss');
    expect(signOf('0.012345')).toBe('gain');
    expect(signOf('0.00')).toBeNull();
    expect(signOf('-0.004')).toBeNull(); // shown as 0.00
  });

  it('counts the credits and what was left out, and the lots still open', () => {
    expect(creditsLine({ total: '5.00', applied: 2, notApplied: 0, unreadable: 0 })).toBe('Credits and rewards: $5.00 (2 applied)');
    expect(creditsLine({ total: '1005.00', applied: 2, notApplied: 1, unreadable: 3 })).toBe("Credits and rewards: $1,005.00 (2 applied) · 1 not applied, so not counted · 3 couldn't be read");
    expect(openLine(3, true)).toBe('Still open: 3 lots (not in the report until they close).');
    expect(openLine(1, false)).toBe("Still open at the year's end: 1 lot (in the year-end values, not the report).");
    expect(problemsSummary(1)).toBe("1 thing the lots couldn't square");
    expect(problemsSummary(12)).toBe("12 things the lots couldn't square");
    expect(interestTypedLine(new Date(2026, 10, 5, 23, 30).getTime())).toBe('Typed in on 2026-11-05.');
  });
});
