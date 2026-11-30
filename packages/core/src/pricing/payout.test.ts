import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PAYS } from './pricing-test-support';
import { market } from '../kalshi/fixtures';
import type { Market, Raw } from '../kalshi/types';
import { countByShape, loadStructuredTargetTypes, payoutTest, structuredTargetTypes, type PayoutFields } from './payout';
import type { FractionReason, PayoutResult } from './types';

// The $1 test's table, plus the cases its safety entries change. IDs, names
// and types are invented.

const ID = '00000000-0000-4000-8000-000000000001';
const ID2 = '00000000-0000-4000-8000-000000000002';

type TestMarket = PayoutFields & Pick<Market, 'floorStrike' | 'capStrike'>;

/** The passing base: `binary`, notional 10000, `greater` with a floor, no functional strike, `default` bounds, no customStrike. */
const BASE: TestMarket = {
  marketType: 'binary',
  notionalValue: 10000,
  strikeType: 'greater',
  floorStrike: '50.5',
  capStrike: null,
  customStrike: null,
  functionalStrike: null,
  settlementBoundsType: 'default',
};

const fraction = (reason: FractionReason): PayoutResult => ({ kind: 'fraction', reason });
const unknown = (...fields: string[]): PayoutResult => ({ kind: 'unknown', fields });
const custom = (o: unknown) => JSON.stringify(o);

interface Row {
  name: string;
  change: Partial<TestMarket>;
  unreadable?: string[];
  result: PayoutResult;
  /** The diagnostic key; null when the result isn't counted by shape. */
  key: string | null;
}

describe('the $1 test', () => {
  const rows: Row[] = [
    { name: 'the base, with no customStrike', change: {}, result: PAYS, key: null },
    { name: 'no strikeType and no customStrike', change: { strikeType: null, floorStrike: null }, result: PAYS, key: null },
    { name: 'a structured-target ID', change: { customStrike: custom({ football_team: ID }) }, result: PAYS, key: null },
    {
      name: 'two structured-target IDs on a structured market',
      change: { strikeType: 'structured', floorStrike: null, customStrike: custom({ football_player: ID, football_team: ID2 }) },
      result: PAYS,
      key: null,
    },
    { name: 'a type not in the list', change: { customStrike: custom({ synthetic_team: ID }) }, result: fraction('custom-strike'), key: 'synthetic_team' },
    { name: 'an empty ID', change: { customStrike: custom({ football_team: '' }) }, result: fraction('custom-strike'), key: 'football_team' },
    { name: 'an ID that isn\'t text', change: { customStrike: custom({ basketball_team: 12345 }) }, result: fraction('custom-strike'), key: 'basketball_team' },
    { name: 'crypto', change: { customStrike: custom({ round_digits: '2' }) }, result: PAYS, key: null },
    { name: 'crypto with round_digits a JSON number', change: { customStrike: custom({ round_digits: 2 }) }, result: fraction('custom-strike'), key: 'round_digits' },
    { name: 'crypto with round_digits empty', change: { customStrike: custom({ round_digits: '' }) }, result: fraction('custom-strike'), key: 'round_digits' },
    { name: 'crypto with round_digits "-1"', change: { customStrike: custom({ round_digits: '-1' }) }, result: fraction('custom-strike'), key: 'round_digits' },
    { name: 'the S&P 500', change: { customStrike: custom({ Index: 'Synthetic Gauge Index' }) }, result: PAYS, key: null },
    { name: 'palladium', change: { customStrike: custom({ front_month_contract: 'X', round_digits: '3' }) }, result: PAYS, key: null },
    {
      name: 'natural gas',
      change: { customStrike: custom({ front_month_contract: 'X', round_digits: '3', strike_date: 'Y' }) },
      result: PAYS,
      key: null,
    },
    {
      name: 'natural gas with an empty strike_date',
      change: { customStrike: custom({ front_month_contract: 'X', round_digits: '3', strike_date: '' }) },
      result: fraction('custom-strike'),
      key: 'front_month_contract,round_digits,strike_date',
    },
    { name: 'weather', change: { customStrike: custom({ City: 'Synthetic City', structured_city_id: ID }) }, result: PAYS, key: null },
    { name: 'weather without its ID', change: { customStrike: custom({ City: 'Synthetic City' }) }, result: fraction('custom-strike'), key: 'City' },
    { name: 'a political party', change: { customStrike: custom({ Party: 'Synthetic Party', political_party: ID }) }, result: PAYS, key: null },
    {
      name: 'a ladder: two target IDs plus its payout keys',
      change: {
        strikeType: 'custom',
        floorStrike: null,
        customStrike: custom({
          football_player: ID,
          football_team: ID2,
          scalar_payout_type: 'synthetic_payout',
          scalar_floor: '0',
          scalar_cap: '100',
          'Payout Per Unit': '$0.0010',
          statistic: 'synthetic yards',
        }),
      },
      result: fraction('custom-strike'),
      key: 'Payout Per Unit,football_player,football_team,scalar_cap,scalar_floor,scalar_payout_type,statistic',
    },
    { name: 'a target ID mixed with a shape key', change: { customStrike: custom({ football_team: ID, round_digits: '2' }) }, result: fraction('custom-strike'), key: 'football_team,round_digits' },
    { name: 'a customStrike kept as an array', change: { customStrike: '["a"]' }, result: unknown('custom_strike'), key: 'not-an-object' },
    { name: 'a customStrike kept as a JSON string', change: { customStrike: '"abc"' }, result: unknown('custom_strike'), key: 'not-an-object' },
    {
      name: 'a customStrike cut off at 2,000 characters',
      change: { customStrike: `{"football_team":"${'a'.repeat(2500)}"}`.slice(0, 2000) },
      result: unknown('custom_strike'),
      key: 'not-an-object',
    },
    { name: 'marketType scalar', change: { marketType: 'scalar' }, result: fraction('market-type'), key: null },
    { name: 'marketType empty', change: { marketType: '' }, result: fraction('market-type'), key: null },
    { name: 'a notional of 9999', change: { notionalValue: 9999 }, result: fraction('notional'), key: null },
    { name: 'a notional of 10001', change: { notionalValue: 10001 }, result: fraction('notional'), key: null },
    { name: 'a null notional', change: { notionalValue: null }, result: unknown('notional_value'), key: 'notional_value' },
    { name: 'strikeType functional', change: { strikeType: 'functional' }, result: fraction('strike-type'), key: null },
    { name: 'strikeType range (a word Kalshi doesn\'t document)', change: { strikeType: 'range' }, result: fraction('strike-type'), key: null },
    { name: 'a strikeType kept as JSON text', change: { strikeType: '{"a":1}' }, result: unknown('strike_type'), key: 'strike_type' },
    { name: 'a settlementBoundsType kept as JSON text', change: { settlementBoundsType: '{"a":1}' }, result: unknown('settlement_bounds_type'), key: 'settlement_bounds_type' },
    { name: 'a functionalStrike "x"', change: { functionalStrike: 'x' }, result: fraction('functional-strike'), key: null },
    { name: 'a functionalStrike of one space', change: { functionalStrike: ' ' }, result: fraction('functional-strike'), key: null },
    { name: 'settlementBoundsType floor', change: { settlementBoundsType: 'floor' }, result: fraction('settlement-bounds'), key: null },
    { name: 'settlementBoundsType null', change: { settlementBoundsType: null }, result: fraction('settlement-bounds'), key: null },
    { name: 'a live mark on custom_strike', change: { customStrike: custom({ round_digits: '2' }) }, unreadable: ['custom_strike'], result: unknown('custom_strike'), key: 'custom_strike' },
    { name: 'a live mark on strike_type', change: {}, unreadable: ['strike_type'], result: unknown('strike_type'), key: 'strike_type' },
  ];

  it.each(rows)('$name', ({ change, unreadable, result, key }) => {
    expect(payoutTest({ ...BASE, ...change }, unreadable ?? [])).toEqual({ result, diagnosticKey: key });
  });

  it('counts two markets failing on the key set {"b", "A"} under one key, in code-unit order', () => {
    const tests = [payoutTest({ ...BASE, customStrike: custom({ b: 'x', A: 'y' }) }, []), payoutTest({ ...BASE, customStrike: custom({ A: 'y', b: 'x' }) }, [])];
    expect(countByShape(tests)).toEqual(new Map([['A,b', 2]]));
  });

  it('counts a market with an array customStrike under not-an-object', () => {
    expect(countByShape([payoutTest({ ...BASE, customStrike: '["a"]' }, [])])).toEqual(new Map([['not-an-object', 1]]));
  });
});

describe('the $1 test, as the parser stores what Kalshi sent', () => {
  /** The base as Kalshi would send it; the fixture has no bounds type, and a $1 market's is `default`. */
  const sent = (overrides: Raw) => market({ settlement_bounds_type: 'default', ...overrides });

  it('passes the fixture as sent', () => {
    expect(payoutTest(sent({}), []).result).toEqual(PAYS);
  });

  it('reads a custom_strike sent as {} as none, and passes', () => {
    expect(payoutTest(sent({ custom_strike: {} }), []).result).toEqual(PAYS);
  });

  it('reads a functional_strike sent as {} as null, and passes', () => {
    expect(payoutTest(sent({ functional_strike: {} }), []).result).toEqual(PAYS);
  });

  it('is unknown for a custom_strike sent as an array, as a string, or long enough to be cut off', () => {
    for (const v of [['a'], 'abc', 'a'.repeat(2500)]) expect(payoutTest(sent({ custom_strike: v }), [])).toEqual({ result: unknown('custom_strike'), diagnosticKey: 'not-an-object' });
  });

  it('is unknown for a strike or bounds type sent as an object, and for a notional sent as none', () => {
    expect(payoutTest(sent({ strike_type: { a: 1 } }), []).result).toEqual(unknown('strike_type'));
    expect(payoutTest(sent({ settlement_bounds_type: { a: 1 } }), []).result).toEqual(unknown('settlement_bounds_type'));
    expect(payoutTest(sent({ notional_value_dollars: undefined }), []).result).toEqual(unknown('notional_value'));
  });

  it('fails a functional_strike mapping', () => {
    expect(payoutTest(sent({ functional_strike: '{"0":0,"100":1}' }), []).result).toEqual(fraction('functional-strike'));
  });
});

describe('each rule of the $1 test, exactly', () => {
  it('passes every strike type that can pay $1', () => {
    for (const strikeType of ['greater', 'greater_or_equal', 'less', 'less_or_equal', 'between', 'custom', 'structured']) {
      expect(payoutTest({ ...BASE, strikeType }, []).result).toEqual(PAYS);
    }
  });

  it('reads a strike or bounds type that isn\'t a plain lowercase word as kept text, so unknown', () => {
    for (const odd of ['Greater', '7', '"greater"', 'greater or equal', '_greater']) {
      expect(payoutTest({ ...BASE, strikeType: odd }, []).result).toEqual(unknown('strike_type'));
      expect(payoutTest({ ...BASE, settlementBoundsType: odd }, []).result).toEqual(unknown('settlement_bounds_type'));
    }
  });

  it('reads kept JSON true, false and null as kept text, so unknown, not as a word', () => {
    for (const kept of ['true', 'false', 'null']) {
      expect(payoutTest({ ...BASE, strikeType: kept }, [])).toEqual({ result: unknown('strike_type'), diagnosticKey: 'strike_type' });
      expect(payoutTest({ ...BASE, settlementBoundsType: kept }, [])).toEqual({ result: unknown('settlement_bounds_type'), diagnosticKey: 'settlement_bounds_type' });
      // marketType isn't read as kept text: a word that isn't "binary" is a fraction (step 2).
      expect(payoutTest({ ...BASE, marketType: kept }, []).result).toEqual(fraction('market-type'));
    }
  });

  it('passes a key set only when every key is a target type, not some', () => {
    expect(payoutTest({ ...BASE, customStrike: custom({ football_team: ID, synthetic_team: ID2 }) }, [])).toEqual({
      result: fraction('custom-strike'),
      diagnosticKey: 'football_team,synthetic_team',
    });
  });

  it('passes a shape only on its exact key set, not one that contains it', () => {
    const supersets = [
      { round_digits: '2', extra: 'x' },
      { City: 'Synthetic City', structured_city_id: ID, Index: 'Synthetic Gauge Index' },
      { Index: 'Synthetic Gauge Index', football_team: ID },
      { front_month_contract: 'X', round_digits: '3', strike_date: 'Y', extra: 'x' },
    ];
    for (const o of supersets) expect(payoutTest({ ...BASE, customStrike: custom(o) }, []).result).toEqual(fraction('custom-strike'));
    expect(payoutTest({ ...BASE, customStrike: custom({ front_month_contract: 'X' }) }, []).result).toEqual(fraction('custom-strike'));
  });

  it('checks every value of a shape: names and IDs are non-empty text, round_digits is digits', () => {
    const bad = [
      { City: 'Synthetic City', structured_city_id: '' },
      { City: '', structured_city_id: ID },
      { Party: 'Synthetic Party', political_party: '' },
      { Party: 'Synthetic Party', political_party: 7 },
      { Index: '' },
      { Index: 5 },
      { front_month_contract: '', round_digits: '3' },
      { front_month_contract: 'X', round_digits: '3.5' },
      { round_digits: ' 2' },
      { round_digits: null },
    ];
    for (const o of bad) expect(payoutTest({ ...BASE, customStrike: custom(o) }, []).result).toEqual(fraction('custom-strike'));
  });

  it('sorts a key set by code unit, not by locale', () => {
    expect(payoutTest({ ...BASE, customStrike: custom({ a: 'x', B: 'y' }) }, []).diagnosticKey).toBe('B,a');
  });

  it('reads an empty object kept as text as unreadable, never a fraction or a pass', () => {
    expect(payoutTest({ ...BASE, customStrike: '{}' }, [])).toEqual({ result: unknown('custom_strike'), diagnosticKey: 'empty-object' });
  });

  it('writes a key that is the empty string as (empty key), never as an empty diagnostic key', () => {
    expect(payoutTest({ ...BASE, customStrike: custom({ '': 'x' }) }, [])).toEqual({ result: fraction('custom-strike'), diagnosticKey: '(empty key)' });
    expect(payoutTest({ ...BASE, customStrike: custom({ b: 'x', '': 'y' }) }, []).diagnosticKey).toBe('(empty key),b');
  });

  it('reads no bound, unless a live mark names it', () => {
    const keptBounds: TestMarket = { ...BASE, floorStrike: 'abc', capStrike: '{"a":1}' }; // bounds kept as text
    expect(payoutTest(keptBounds, []).result).toEqual(PAYS);
    for (const field of ['floor_strike', 'cap_strike', 'additional_metadata']) expect(payoutTest(BASE, [field])).toEqual({ result: unknown(field), diagnosticKey: field });
  });

  it('ignores a live mark on a field that doesn\'t change the payout', () => {
    expect(payoutTest(BASE, ['price_ranges']).result).toEqual(PAYS);
  });

  it('names every unreadable field, sorted, and counts the market once under them all', () => {
    const t = payoutTest({ ...BASE, marketType: 'scalar', notionalValue: null, strikeType: '{"a":1}', customStrike: '["a"]' }, ['floor_strike', 'strike_type']);
    expect(t).toEqual({ result: unknown('custom_strike', 'floor_strike', 'notional_value', 'strike_type'), diagnosticKey: 'floor_strike,not-an-object,notional_value,strike_type' });
  });

  it('gives the first failing step as the reason', () => {
    const ladder = custom({ football_team: ID, scalar_cap: '100' });
    const cases: [Partial<TestMarket>, PayoutResult][] = [
      [{ notionalValue: null, marketType: 'scalar' }, unknown('notional_value')],
      [{ customStrike: '["a"]', marketType: 'scalar' }, unknown('custom_strike')],
      [{ marketType: 'scalar', notionalValue: 5000 }, fraction('market-type')],
      [{ notionalValue: 5000, strikeType: 'functional' }, fraction('notional')],
      [{ strikeType: 'functional', functionalStrike: 'x' }, fraction('strike-type')],
      [{ functionalStrike: 'x', settlementBoundsType: 'floor' }, fraction('functional-strike')],
      [{ settlementBoundsType: 'floor', customStrike: ladder }, fraction('settlement-bounds')],
    ];
    for (const [change, result] of cases) expect(payoutTest({ ...BASE, ...change }, [])).toEqual({ result, diagnosticKey: result.kind === 'unknown' ? expect.any(String) : null });
  });
});

describe('the structured-target types file', () => {
  const SEEDED = [
    'baseball_team',
    'basketball_player',
    'basketball_team',
    'boxing_competitor',
    'company',
    'darts_competitor',
    'esports_competitor',
    'football_player',
    'football_team',
    'golf_competitor',
    'hockey_player',
    'hockey_team',
    'musician',
    'soccer_team',
    'table_tennis_competitor',
    'tennis_competitor',
    'tennis_doubles_competitor',
    'ufc_competitor',
  ];
  const entry = (type: string, more: Record<string, unknown> = {}) => ({ type, checked: '2026-11-11', source: 'invented for a test', ...more });
  const file = (...entries: unknown[]) => ({ version: 1, entries });

  it('the committed file is valid and holds the 18 seeded types', () => {
    const committed: unknown = JSON.parse(readFileSync(new URL('./structured-target-types.json', import.meta.url), 'utf8'));
    const loaded = loadStructuredTargetTypes(committed);
    expect(loaded.problems).toEqual([]);
    expect([...loaded.types].sort()).toEqual(SEEDED);
    // The list the test uses by default is the same file, bundled.
    expect(structuredTargetTypes.problems).toEqual([]);
    expect([...structuredTargetTypes.types].sort()).toEqual(SEEDED);
  });

  it('accepts an entry with a note', () => {
    expect(loadStructuredTargetTypes(file(entry('synthetic_team', { note: 'a reviewed addition' })))).toEqual({ types: new Set(['synthetic_team']), problems: [] });
  });

  it('lets the list decide: a type added to it passes', () => {
    const list = loadStructuredTargetTypes(file(entry('synthetic_team')));
    expect(payoutTest({ ...BASE, customStrike: custom({ synthetic_team: ID }) }, [], list).result).toEqual(PAYS);
    expect(payoutTest({ ...BASE, customStrike: custom({ football_team: ID }) }, [], list).result).toEqual(fraction('custom-strike'));
  });

  const invalid: [string, unknown][] = [
    ['a duplicate type', file(entry('football_team'), entry('football_team'))],
    ['an unknown key in an entry', file(entry('football_team', { league: 'x' }))],
    ['a type with a capital letter', file(entry('Football_team'))],
    ['a missing source', file({ type: 'football_team', checked: '2026-11-11' })],
    ['an empty source', file(entry('football_team', { source: '' }))],
    ['a source of only spaces', file(entry('football_team', { source: '   ' }))],
    ['a type starting with a digit', file(entry('1_team'))],
    ['a type that isn\'t text', file(entry('football_team', { type: 7 }))],
    ['a checked date in another form', file(entry('football_team', { checked: '2026-11-1' }))],
    ['a checked date that doesn\'t exist', file(entry('football_team', { checked: '2026-02-30' }))],
    ['a missing checked date', file({ type: 'football_team', source: 'x' })],
    ['a note that isn\'t text', file(entry('football_team', { note: 1 }))],
    ['an entry that isn\'t an object', file(entry('football_team'), 'basketball_team')],
    ['an unknown key at the top', { ...file(entry('football_team')), extra: true }],
    ['another version', { version: 2, entries: [entry('football_team')] }],
    ['no entries list', { version: 1 }],
    ['not an object', [entry('football_team')]],
  ];

  it.each(invalid)('is invalid with %s, and then no key counts as a type', (_name, f) => {
    const loaded = loadStructuredTargetTypes(f);
    expect(loaded.problems.length).toBeGreaterThan(0);
    expect(loaded.types.size).toBe(0);
    expect(payoutTest({ ...BASE, customStrike: custom({ football_team: ID }) }, [], loaded)).toEqual({ result: fraction('custom-strike'), diagnosticKey: 'football_team' });
  });
});
