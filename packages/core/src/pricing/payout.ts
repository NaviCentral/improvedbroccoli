/**
 * The $1 test: whether a market pays $1 or nothing, so that value numbers can assume a $1 payout.
 *
 * The test reads the market row with the hub's merged live strikes already on top, and the hub's unreadable marks for the
 * market. It is pure. The structured-target types are a reviewed list, the JSON file beside
 * this one, bundled with the core and validated once when this module loads; a caller may pass another list.
 *
 * Combo markets aren't tested: the event read drops them before the test is reached.
 */

import type { Market } from '../kalshi/types';
import committedTypesFile from './structured-target-types.json';
import type { FractionReason, PayoutResult } from './types';

// ---- The structured-target types file --------------------------------------

/** The structured-target types file, validated. */
export interface StructuredTargetTypes {
  /** The types a `custom_strike` key may name. Empty when the file is invalid: then no key counts as a type. */
  types: ReadonlySet<string>;
  /** Why the file is invalid, for the diagnostics; [] when it is valid. */
  problems: string[];
}

const FILE_KEYS = new Set(['version', 'entries']);
const ENTRY_KEYS = new Set(['type', 'checked', 'source', 'note']);
const TYPE = /^[a-z][a-z0-9_]*$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Validates the structured-target types file: `{ "version": 1, "entries": [...] }`, each entry with a `type`
 * (`^[a-z][a-z0-9_]*$`), the date it was `checked` (`YYYY-MM-DD`), a `source` that isn't empty or only spaces and an optional `note`. Any other
 * key, a duplicate type or a value that fails its rule makes the whole file invalid, and then no type is returned.
 */
export function loadStructuredTargetTypes(file: unknown): StructuredTargetTypes {
  if (!isPlainObject(file)) return { types: new Set(), problems: ['the file is not a JSON object'] };
  const problems: string[] = [];
  const types = new Set<string>();
  for (const key of Object.keys(file)) if (!FILE_KEYS.has(key)) problems.push(`unknown key ${quoted(key)}`);
  if (file.version !== 1) problems.push('"version" is not 1');
  const entries = file.entries;
  if (!Array.isArray(entries)) {
    problems.push('"entries" is not a list');
  } else {
    entries.forEach((entry: unknown, i) => {
      const at = `entry ${i + 1}`;
      if (!isPlainObject(entry)) {
        problems.push(`${at} is not a JSON object`);
        return;
      }
      for (const key of Object.keys(entry)) if (!ENTRY_KEYS.has(key)) problems.push(`${at}: unknown key ${quoted(key)}`);
      const { type, checked, source, note } = entry;
      if (typeof type !== 'string' || !TYPE.test(type)) problems.push(`${at}: "type" isn't lowercase letters, digits and underscores`);
      else if (types.has(type)) problems.push(`${at}: duplicate type ${type}`);
      else types.add(type);
      if (typeof checked !== 'string' || !isDate(checked)) problems.push(`${at}: "checked" isn't a date (YYYY-MM-DD)`);
      if (typeof source !== 'string' || source.trim() === '') problems.push(`${at}: "source" is missing or empty`);
      if (note !== undefined && typeof note !== 'string') problems.push(`${at}: "note" isn't text`);
    });
  }
  return problems.length === 0 ? { types, problems } : { types: new Set(), problems };
}

/** The committed list, validated when the core loads. */
export const structuredTargetTypes: StructuredTargetTypes = loadStructuredTargetTypes(committedTypesFile);

// ---- The test ---------------------------------------------------------------------------------

/** The fields the $1 test reads. A whole `Market` will do; it reads no bound (the coverage proof does), unless a live mark names one. */
export type PayoutFields = Pick<Market, 'marketType' | 'notionalValue' | 'strikeType' | 'customStrike' | 'functionalStrike' | 'settlementBoundsType'>;

/** The $1 test's result, and the key under which its failure is counted. */
export interface PayoutTest {
  result: PayoutResult;
  /**
   * Never a value, only keys or field names, sorted by code unit (JavaScript's default string order, not a locale's) and
   * joined with commas:
   *   - a step-7 failure: the `customStrike`'s key set (`Payout Per Unit,football_player,…`), a key that is the empty
   *     string written `(empty key)`;
   *   - `unknown`: the fields it names, with `not-an-object` standing for a `customStrike` that isn't a JSON object and
   *     `empty-object` for one with no keys;
   *   - null for a pass, and for a failure at steps 2 to 6, which has no shape.
   */
  diagnosticKey: string | null;
}

/** Kalshi's strike types that can pay $1 (step 4): its eight documented values but `functional`. Null (none) passes too. */
const STRIKE_TYPES = new Set(['greater', 'greater_or_equal', 'less', 'less_or_equal', 'between', 'custom', 'structured']);
/** Every Kalshi value of `strike_type` and `settlement_bounds_type` is a plain lowercase word; anything else is kept JSON text. */
const WORD = /^[a-z][a-z_]*$/;
/** Kept JSON `true`, `false` and `null` read as words to `WORD`, but they are kept JSON text, not a value Kalshi documents. */
const JSON_WORDS = new Set(['true', 'false', 'null']);
/** Whether a kept field is a plain word Kalshi could have sent, not kept JSON text. Shared with readable.ts, so the two can't drift. */
export const isWord = (text: string): boolean => WORD.test(text) && !JSON_WORDS.has(text);
/** The live marks that make the result unknown (step 1). A mark on `price_ranges` isn't one: tick bands don't change the payout. */
const MARKED_FIELDS = ['strike_type', 'floor_strike', 'cap_strike', 'custom_strike', 'additional_metadata'];

type Check = (v: unknown) => boolean;
/** An ID: a JSON string that isn't empty. Its format isn't documented, so a UUID isn't required. */
const anId: Check = (v) => typeof v === 'string' && v !== '';
/** A name (`City`, `Index`, `Party`, `front_month_contract`, `strike_date`): a JSON string that isn't empty. */
const aName: Check = (v) => typeof v === 'string' && v !== '';
/** `round_digits`: a JSON string of digits only. A JSON number fails. */
const digits: Check = (v) => typeof v === 'string' && /^[0-9]+$/.test(v);

/** The six metadata shapes: each an exact key set, with each key's value check. */
const SHAPES: ReadonlyArray<ReadonlyMap<string, Check>> = [
  new Map([['City', aName], ['structured_city_id', anId]]), // weather
  new Map([['round_digits', digits]]), // crypto
  new Map([['Index', aName]]), // the S&P 500
  new Map([['front_month_contract', aName], ['round_digits', digits]]), // palladium
  new Map([['Party', aName], ['political_party', anId]]), // a political party
  new Map([['front_month_contract', aName], ['round_digits', digits], ['strike_date', aName]]), // natural gas
];

const PAYS: PayoutTest = { result: { kind: 'pays-one-dollar' }, diagnosticKey: null };

/**
 * The $1 test: every step must hold, checked in order, the first failure giving the result.
 *   1. nothing is unreadable, or the result is `unknown`, naming the fields (never `fraction`);
 *   2. `marketType` is `binary`;
 *   3. `notionalValue` is exactly 10000 ($1);
 *   4. `strikeType` is null or a type that can pay $1 (`functional` and any other word fail);
 *   5. `functionalStrike` is null;
 *   6. `settlementBoundsType` is `default` (null fails);
 *   7. `customStrike` is null, or an object (never an empty one) whose keys are all structured-target types holding IDs, or whose key set is
 *      exactly one of the six metadata shapes with each value passing its check.
 *
 * `market` is the row with the hub's merged live strikes on top; `unreadable` is the hub's marks for the market (Kalshi's
 * field names).
 */
export function payoutTest(market: PayoutFields, unreadable: readonly string[], targetTypes: StructuredTargetTypes = structuredTargetTypes): PayoutTest {
  // 1. Unreadable is never absent.
  const fields = MARKED_FIELDS.filter((f) => unreadable.includes(f));
  const custom = market.customStrike === null ? null : jsonObject(market.customStrike);
  // No key at all is as unreadable as no object: Kalshi sends `{}` for none, which the parser stores as null.
  const customShape = market.customStrike === null ? null : custom === null ? 'not-an-object' : Object.keys(custom).length === 0 ? 'empty-object' : null;
  if (customShape !== null) fields.push('custom_strike');
  if (market.strikeType !== null && !isWord(market.strikeType)) fields.push('strike_type');
  if (market.settlementBoundsType !== null && !isWord(market.settlementBoundsType)) fields.push('settlement_bounds_type');
  // The parser stores an unreadable and an absent notional alike as null, so a null can't be read as either.
  if (market.notionalValue === null) fields.push('notional_value');
  if (fields.length > 0) {
    const named = byCodeUnit([...new Set(fields)]);
    const key = byCodeUnit(named.map((f) => (f === 'custom_strike' && customShape !== null ? customShape : f)));
    return { result: { kind: 'unknown', fields: named }, diagnosticKey: key.join(',') };
  }

  if (market.marketType !== 'binary') return fraction('market-type'); // 2
  if (market.notionalValue !== 10000) return fraction('notional'); // 3: an integer, never a float comparison
  if (market.strikeType !== null && !STRIKE_TYPES.has(market.strikeType)) return fraction('strike-type'); // 4
  if (market.functionalStrike !== null) return fraction('functional-strike'); // 5: any text, whitespace included
  if (market.settlementBoundsType !== 'default') return fraction('settlement-bounds'); // 6

  // 7. Step 1 has sent any customStrike that isn't a JSON object, or has no key, to unknown.
  if (custom === null) return PAYS;
  const keys = Object.keys(custom);
  if (allTargets(custom, keys, targetTypes.types) || isMetadataShape(custom, keys)) return PAYS;
  return { result: { kind: 'fraction', reason: 'custom-strike' }, diagnosticKey: byCodeUnit(keys.map((k) => (k === '' ? '(empty key)' : k))).join(',') };
}

/** Counts failures by their diagnostic key, for the core's status detail. Passes and failures at steps 2 to 6 have no key and aren't counted. */
export function countByShape(tests: Iterable<PayoutTest>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { diagnosticKey: key } of tests) if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

// ---- Helpers --------------------------------------------------------------------------------------------------------

function fraction(reason: FractionReason): PayoutTest {
  return { result: { kind: 'fraction', reason }, diagnosticKey: null };
}

/** Every key is a known structured-target type and holds an ID. */
function allTargets(custom: Record<string, unknown>, keys: string[], types: ReadonlySet<string>): boolean {
  return keys.every((k) => types.has(k) && anId(custom[k]));
}

/** The key set is exactly one of the six shapes (equal, not merely containing it), and each value passes its check. */
function isMetadataShape(custom: Record<string, unknown>, keys: string[]): boolean {
  return SHAPES.some(
    (shape) =>
      shape.size === keys.length &&
      keys.every((k) => {
        const check = shape.get(k);
        return check !== undefined && check(custom[k]);
      }),
  );
}

/** JSON text as an object, or null when it isn't one: an array, a JSON string or number, or text that doesn't parse (cut off). */
function jsonObject(text: string): Record<string, unknown> | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  return isPlainObject(v) ? v : null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Sorted by UTF-16 code unit, so a capital comes before any lowercase letter, whatever the locale. */
function byCodeUnit(list: string[]): string[] {
  return [...list].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** A real calendar date written as `YYYY-MM-DD`. */
function isDate(text: string): boolean {
  const m = DATE.exec(text);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysIn = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return daysIn !== undefined && day >= 1 && day <= daysIn;
}

/** A key named in a problem, cut short: the file is reviewed, but a message stays readable. */
function quoted(key: string): string {
  return JSON.stringify(key.slice(0, 40));
}
