/**
 * A market's numeric bounds from its strike fields. One
 * function for the coverage proof and the threshold ladder, so the two can't drift apart. Pure.
 *
 * `between` is [floor, cap], `greater` (floor, ∞), `greater_or_equal` [floor, ∞), `less` (−∞, cap) and `less_or_equal`
 * (−∞, cap]. Bounds are exact decimals, never rounded.
 */
import { compareExact, parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';

/** The strike fields the bounds are read from: the row with the hub's merged live strikes on top. */
export interface StrikeFields {
  strikeType: string | null;
  /** Exact decimal text; text that doesn't parse is a bound improvedbroccoli couldn't read. */
  floorStrike: string | null;
  capStrike: string | null;
  /**
   * The hub's unreadable marks for this market: Kalshi field names a live message couldn't read, kept until a
   * later message or a fresh read supplies them readable. A mark on `strike_type`, `floor_strike`,
   * `cap_strike` or `additional_metadata` (which can carry the strikes) leaves the market with no numeric bounds: the field is unknown, not absent.
   */
  unreadable: readonly string[];
}

/** One end of a market's YES range: the exact bound (and the text it was read from), and whether the bound itself is in the range. */
export interface Bound {
  value: ExactDecimal;
  text: string;
  inclusive: boolean;
}

/** A market's YES range. A null end is unbounded on that side: a null `lower` is a lower tail, a null `upper` an upper one. */
export interface StrikeRange {
  lower: Bound | null;
  upper: Bound | null;
}

const BOUND_FIELDS: ReadonlySet<string> = new Set(['strike_type', 'floor_strike', 'cap_strike', 'additional_metadata']);

/**
 * A market's numeric bounds, or null when it has none: its strike type has no row in the table, a required bound is missing or
 * doesn't parse, the other bound isn't null (bounds that contradict the type, readable or not), a `between` has floor > cap
 * (floor = cap is allowed), or a live mark names a strike field (or `additional_metadata`, which can carry them).
 */
export function strikeBounds(m: StrikeFields): StrikeRange | null {
  if (m.unreadable.some((f) => BOUND_FIELDS.has(f))) return null;
  const end = (text: string | null, inclusive: boolean): Bound | null => {
    if (text === null) return null;
    const value = parseExactDecimal(text);
    return value === null ? null : { value, text, inclusive };
  };
  switch (m.strikeType) {
    case 'between': {
      const lower = end(m.floorStrike, true);
      const upper = end(m.capStrike, true);
      if (lower === null || upper === null || compareExact(lower.value, upper.value) > 0) return null;
      return { lower, upper };
    }
    case 'greater':
    case 'greater_or_equal': {
      if (m.capStrike !== null) return null;
      const lower = end(m.floorStrike, m.strikeType === 'greater_or_equal');
      return lower === null ? null : { lower, upper: null };
    }
    case 'less':
    case 'less_or_equal': {
      if (m.floorStrike !== null) return null;
      const upper = end(m.capStrike, m.strikeType === 'less_or_equal');
      return upper === null ? null : { lower: null, upper };
    }
    default:
      return null;
  }
}
