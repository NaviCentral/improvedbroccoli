import { describe, expect, it } from 'vitest';
import { syntheticMarket } from '../kalshi/fixtures';
import { parseEventWithMarkets } from '../kalshi/parse';
import type { EventMarket } from '../kalshi/types';
import { readableFields } from './readable';

// SYNTHETIC data only: the markets go through the real parser, so the kept text is what the parser keeps.
function market(overrides: Record<string, unknown> = {}): EventMarket {
  const read = parseEventWithMarkets({ event: { event_ticker: 'KXSYN-26JAN01', series_ticker: 'KXSYN', markets: [syntheticMarket({ ticker: 'KXSYN-26JAN01-A', ...overrides })] } });
  return read.markets[0]!;
}

const ALL = ['strike_type', 'floor_strike', 'cap_strike', 'custom_strike'];

describe('the fields of a fresh market that came back readable', () => {
  it('counts a field Kalshi left out as readable (known absent), and a well-formed value too', () => {
    expect(readableFields(market({ strike_type: 'between', floor_strike: 10, cap_strike: 20.5 }))).toEqual(ALL);
    // No custom strike at all, no strikes at all: absent is readable.
    expect(readableFields(market({ strike_type: undefined, floor_strike: undefined, cap_strike: undefined, custom_strike: undefined }))).toEqual(ALL);
    expect(readableFields(market({ custom_strike: {} }))).toContain('custom_strike'); // `{}` is stored as none
  });

  it('counts a custom strike that is an object as readable, and one that is any other thing as not', () => {
    expect(readableFields(market({ custom_strike: { football_team: 'abc' } }))).toContain('custom_strike');
    for (const bad of [['a'], 'abc', 7, true]) expect(readableFields(market({ custom_strike: bad }))).not.toContain('custom_strike');
  });

  it('does not count a strike kept as text: not a plain decimal, whatever it was', () => {
    for (const bad of ['ten', { v: 1 }, [1], true]) {
      const fields = readableFields(market({ floor_strike: bad, cap_strike: bad }));
      expect(fields).toEqual(['strike_type', 'custom_strike']);
    }
    // One strike at a time: a kept-text cap beside a good floor.
    expect(readableFields(market({ strike_type: 'greater', floor_strike: 5, cap_strike: 'x' }))).toEqual(['strike_type', 'floor_strike', 'custom_strike']);
    expect(readableFields(market({ floor_strike: 'x', cap_strike: 5 }))).toEqual(['strike_type', 'cap_strike', 'custom_strike']);
  });

  it('counts a strike type that is a word as readable, and kept text (a number, an object, a boolean) as not', () => {
    expect(readableFields(market({ strike_type: 'greater_or_equal' }))).toContain('strike_type');
    for (const bad of [5, { a: 1 }, true, false, ['x']]) expect(readableFields(market({ strike_type: bad }))).not.toContain('strike_type');
  });
});
