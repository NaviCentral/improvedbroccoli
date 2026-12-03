import { describe, expect, it } from 'vitest';
import { bankrollText, DEFAULT_GRID_COLUMNS, kellyText, parseBankroll, parseKelly, shownColumns, toggledColumns } from './settings-model';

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

  it('nothing saved shows the default four, and the outcome is always on', () => {
    const all = ['outcome', 'bid', 'ask', 'last', 'volume', 'ownerPosition'];
    expect([...shownColumns(null, all)]).toEqual(['outcome', 'bid', 'ask', 'last']);
    expect([...shownColumns(['volume'], all)]).toEqual(['outcome', 'volume']);
  });

  it('a column ticked or cleared saves a list that keeps the others, ticking back to the default four saves null, and the outcome stays', () => {
    const all = ['outcome', 'bid', 'ask', 'last', 'volume', 'ownerPosition'];
    expect(DEFAULT_GRID_COLUMNS).toEqual(['outcome', 'bid', 'ask', 'last']);
    expect(toggledColumns(null, all, 'volume', true)).toEqual(['outcome', 'bid', 'ask', 'last', 'volume']);
    expect(toggledColumns(['outcome', 'bid', 'ask', 'last', 'volume'], all, 'ownerPosition', true)).toEqual(['outcome', 'bid', 'ask', 'last', 'volume', 'ownerPosition']);
    expect(toggledColumns(null, all, 'bid', false)).toEqual(['outcome', 'ask', 'last']);
    expect(toggledColumns(['outcome', 'ask', 'last'], all, 'bid', true)).toBeNull();
    expect(toggledColumns(['outcome', 'bid', 'ask', 'last', 'volume'], all, 'volume', false)).toBeNull();
    expect(toggledColumns(null, all, 'outcome', false)).toBeNull();
  });
});
