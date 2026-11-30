/**
 * Tick bands: which prices are valid.
 *
 * The source of truth is a market's `price_ranges`, never its `price_level_structure` label: Kalshi's live enum has two labels
 * no page documents. Each band is a `PriceRange` `{ start, end, step }` in $0.0001 units, from the market row, replaced by a
 * `created` or `price_level_structure_updated` message.
 *
 * Inferred, not documented: that an order at $0 or $1 has no purpose, and that a band's `end` belongs to it (bands may share an
 * end point, and a price valid in either band is valid).
 *
 * Bands don't enter value numbers, which use the prices the book holds. They decide whether a typed price is valid (the ticket's and
 * the gateway's price checks) and the book panel's finest grouping. Pure, integers only.
 */
import type { PriceRange } from '../kalshi/types';

/** $1 in price units. */
const DOLLAR = 10_000;

/** `unknown` when the bands are: no price can then be judged valid, so a typed price is refused. */
export type PriceValidity = 'valid' | 'invalid' | 'unknown';

/**
 * The bands, or null when they are unknown: an empty list, null (the market's steps aren't known, such as after a live message
 * without readable ones), or a band that can't be used (a step that isn't a positive integer, or an end before its start).
 */
function usableBands(bands: readonly PriceRange[] | null): readonly PriceRange[] | null {
  if (bands === null || bands.length === 0) return null;
  for (const b of bands) {
    if (!Number.isSafeInteger(b.start) || !Number.isSafeInteger(b.end) || !Number.isSafeInteger(b.step)) return null;
    if (b.step <= 0 || b.end < b.start) return null;
  }
  return bands;
}

/**
 * Whether a price ($0.0001 units) is valid: strictly between $0 and $1, and on some band's steps (start ≤ p ≤ end, with p − start
 * a whole multiple of the step). `bands` is the market's `priceRanges`, or null when its steps aren't known.
 */
export function priceValidity(price: number, bands: readonly PriceRange[] | null): PriceValidity {
  const known = usableBands(bands);
  if (known === null) return 'unknown';
  if (!Number.isSafeInteger(price) || price <= 0 || price >= DOLLAR) return 'invalid';
  return known.some((b) => b.start <= price && price <= b.end && (price - b.start) % b.step === 0) ? 'valid' : 'invalid';
}

/** The finest step any band holds ($0.0001 units): the smallest step the book panel's grouping offers. Null when the bands are unknown. */
export function finestStep(bands: readonly PriceRange[] | null): number | null {
  const known = usableBands(bands);
  return known === null ? null : Math.min(...known.map((b) => b.step));
}
