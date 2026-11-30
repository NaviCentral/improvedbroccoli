/**
 * An order's maximum cost and maximum fee, for the day's cost (step 7b-ii; KaDesk's decision 26 point 2: worked out as the gateway's own will be,
 * step 9). In improvedbroccoli's units (money.ts): prices in $0.0001, counts in 0.01 contracts, money in $0.000001, so a price times a count is
 * money.
 *
 * - **The cost** is what the order pays for its whole count at its limit: a YES buy (`bid`) pays its yes price a contract, a NO buy
 *   (`ask` on the YES book) pays $1 less the yes price. An order that would close a position instead is counted as if it opened one,
 *   the larger.
 * - **The fee** is the most Kalshi can charge it (docs/market-data.md, "Fees", "For the order caps"): the fee per contract peaks at 50
 *   cents, so an order that may fill at its limit or better is priced at the paid price nearest 50 cents it can reach; the multiplier is
 *   the largest that may be in force at any time from the order's creation on (`largestMultiplierSince`); and the bound is `feeBound`'s
 *   (pricing/fees.ts): rounded up, plus $0.000001 a possible fill, plus a cent the rounding accumulator may keep.
 *
 * **The largest multiplier since a time.** For each of the two fee levels (the event's override pair and the series' fee) it counts every
 * value the level may have held from that time on: the one in force then (the latest change listed at or before it, or the row's when
 * every change listed after it was still to come when the row was read), the row's, and every change listed after it, those still to
 * come included. The series' values count only when the event's override may be absent at
 * some point (one of the event's values is no override); the fee in force now (`resolveFee`'s) counts too. The values are taken as a
 * set, not a timeline, so the bound holds whatever the order of changes at one second, and with a row a little behind its list. The time
 * is taken a minute early (`CHANGE_MARGIN`: Kalshi's cache and a clock difference). The answer is undefined, and the order unpriced (no
 * new order goes until it is priced, KaDesk's decision 26 point 2), when a value can't be priced (one-sided, a type improvedbroccoli doesn't price, a
 * multiplier it can't read) or the value in force at the start can't be known: a change is listed after the start and at or before the
 * row's read, and none at or before the start, so the value before that change is nowhere.
 *
 * Pure. A price or count out of range throws a RangeError from both the cost and the fee, and so does a cost beyond a safe integer; a fee
 * beyond one answers undefined. The caller catches both.
 */
import { compareExact, parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import { CENT_GRID, CHANGE_MARGIN, feeBound, TAKER_FEE_TYPES, type Fee, type FeeInputs } from '../pricing/fees';

const DOLLAR = 10_000;
const HALF = 5_000;

function check(yesPrice: number, count: number): void {
  if (!Number.isSafeInteger(yesPrice) || yesPrice <= 0 || yesPrice >= DOLLAR) throw new RangeError('order cost: a price not between $0 and $1');
  if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError('order cost: a count that is not positive');
}

/** The price a contract is paid at the order's limit: its yes price for a YES buy, $1 less it for a NO buy. */
export function paidLimit(bookSide: 'bid' | 'ask', yesPrice: number): number {
  return bookSide === 'bid' ? yesPrice : DOLLAR - yesPrice;
}

/** The most the order pays for its whole count, fees apart, in $0.000001. */
export function maxOrderCost(bookSide: 'bid' | 'ask', yesPrice: number, count: number): number {
  check(yesPrice, count);
  const cost = paidLimit(bookSide, yesPrice) * count;
  if (!Number.isSafeInteger(cost)) throw new RangeError('order cost: beyond a safe integer');
  return cost;
}

/** The paid price at which the order's fee per contract is largest: its paid limit, or 50 cents when the limit is above it. */
export function worstFeePrice(bookSide: 'bid' | 'ask', yesPrice: number): number {
  return Math.min(paidLimit(bookSide, yesPrice), HALF);
}

/** A fee pair as a row or a change holds it (a type and a multiplier, as text). */
export interface FeePair {
  feeType: string | null;
  multiplier: string | null;
}

/** A pair's multiplier when improvedbroccoli can price it (both halves, a quadratic type and a readable, non-negative multiplier), else undefined. */
function priced(pair: FeePair): ExactDecimal | undefined {
  if (pair.feeType === null || !(TAKER_FEE_TYPES as readonly string[]).includes(pair.feeType) || pair.multiplier === null) return undefined;
  const m = parseExactDecimal(pair.multiplier);
  return m === null || m.units < 0n ? undefined : m;
}

interface Change {
  at: number;
  pair: FeePair;
}

/**
 * The values a level may have held from `start` on: its row, every change at the latest time at or before `start`, and every change
 * after it. With no change at or before `start`, the row holds the value then only if every change after `start` was still to come
 * when the row was read (after `readAt`); otherwise the value before the first change is unknown, and the answer is undefined.
 */
function valuesSince(row: FeePair, readAt: number, changes: readonly Change[], start: number): FeePair[] | undefined {
  let lastBefore: number | undefined;
  for (const c of changes) if (c.at <= start && (lastBefore === undefined || c.at > lastBefore)) lastBefore = c.at;
  const values: FeePair[] = [row];
  let pastAfter = false;
  for (const c of changes) {
    if (c.at > start) {
      values.push(c.pair);
      if (c.at <= readAt) pastAfter = true;
    } else if (c.at === lastBefore) {
      values.push(c.pair);
    }
  }
  if (pastAfter && lastBefore === undefined) return undefined;
  return values;
}

/**
 * The largest multiplier that may be in force at any time from `fromSec` (Unix seconds) on, given the inputs `fee` was resolved from
 * (see the header). Undefined when it can't be known.
 */
export function largestMultiplierSince(inputs: FeeInputs, fee: Fee, fromSec: number): ExactDecimal | undefined {
  const { event, series, eventFeeChanges, seriesFeeChanges } = inputs;
  if (event === null || series === null || eventFeeChanges === null || seriesFeeChanges === null) return undefined;
  const start = fromSec - CHANGE_MARGIN;
  const eventTicker = event.value.eventTicker;
  const eventValues = valuesSince(
    { feeType: event.value.feeTypeOverride, multiplier: event.value.feeMultiplierOverride },
    event.readAt,
    eventFeeChanges.value.changes
      .filter((c) => c.eventTicker === eventTicker)
      .map((c) => ({ at: c.scheduledTs, pair: { feeType: c.feeTypeOverride, multiplier: c.feeMultiplierOverride } })),
    start,
  );
  if (eventValues === undefined) return undefined;
  let largest = fee.multiplier;
  let mayBeAbsent = false;
  for (const pair of eventValues) {
    if (pair.feeType === null && pair.multiplier === null) {
      mayBeAbsent = true;
      continue;
    }
    const m = priced(pair);
    if (m === undefined) return undefined;
    if (compareExact(m, largest) > 0) largest = m;
  }
  if (!mayBeAbsent) return largest;
  const seriesTicker = series.value.ticker;
  const seriesValues = valuesSince(
    { feeType: series.value.feeType, multiplier: series.value.feeMultiplier },
    series.readAt,
    seriesFeeChanges.value.changes
      .filter((c) => c.seriesTicker === seriesTicker)
      .map((c) => ({ at: c.scheduledTs, pair: { feeType: c.feeType, multiplier: c.feeMultiplier } })),
    start,
  );
  if (seriesValues === undefined) return undefined;
  for (const pair of seriesValues) {
    const m = priced(pair);
    if (m === undefined) return undefined;
    if (compareExact(m, largest) > 0) largest = m;
  }
  return largest;
}

/** The most fee Kalshi can charge the order at this multiplier, in $0.000001, or undefined when it is beyond a safe integer. */
export function maxOrderFee(multiplier: ExactDecimal, bookSide: 'bid' | 'ask', yesPrice: number, count: number): number | undefined {
  check(yesPrice, count);
  try {
    return feeBound([{ price: worstFeePrice(bookSide, yesPrice), qty: count }], multiplier, CENT_GRID);
  } catch {
    return undefined; // a multiplier so large the bound is beyond a safe integer (or one feeBound refuses): unpriced
  }
}
