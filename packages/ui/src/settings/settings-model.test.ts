import { describe, expect, it } from 'vitest';
import { bankrollText, kellyText, parseBankroll, parseKelly, toggledColumns } from './settings-model';

describe('the settings dialog\'s typing', () => {
  it('reads a bankroll in dollars, empty as Kalshi\'s portfolio value, and refuses what the core would', () => {
    expect(parseBankroll('2,500')).toEqual({ ok: true, value: 2_500_000_000 });
    expect(parseBankroll('  ')).toEqual({ ok: true, value: null });
    expect(parseBankroll('0.5').ok).toBe(false);
    expect(parseBankroll('abc').ok).toBe(false);
    expect(bankrollText(2_500_000_000)).toBe('2500');
  });

  it('reads the Kelly share in percent', () => {
    expect(parseKelly('25%')).toEqual({ ok: true, value: 0.25 });
    expect(parseKelly('100')).toEqual({ ok: true, value: 1 });
    expect(parseKelly('0').ok).toBe(false);
    expect(parseKelly('101').ok).toBe(false);
    expect(kellyText(0.25)).toBe('25');
  });

  it('clearing a column saves a list, ticking the last one back saves null, and the outcome stays', () => {
    const all = ['outcome', 'bid', 'ask'];
    expect(toggledColumns(null, all, 'bid', false)).toEqual(['outcome', 'ask']);
    expect(toggledColumns(['outcome', 'ask'], all, 'bid', true)).toBeNull();
    expect(toggledColumns(null, all, 'outcome', false)).toBeNull();
  });
});
