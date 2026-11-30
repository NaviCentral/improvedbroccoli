/**
 * Taker fees.
 *
 * Where Kalshi's terms are unverified, fees are counted pessimistically: that can only make the owner miss an edge, never chase
 * a false one. Only taker fees are counted, since expected value is for buying now.
 *
 * The formula is 0.07 × M × C × P × (1 − P) (inferred: only its one-contract worked example is verified). In improvedbroccoli's units, with
 * c in 0.01 contracts, p in $0.0001 and M = m / 10^s:
 *
 *   exact fee in money units = m × 7 × c × p × (10000 − p) / 10^(s + 6)
 *
 * An order's fee is bounded, not computed exactly: the exact fees of the levels it walks, added and rounded up once
 * to a money unit, plus $0.000001 for each fill it could have (q of them, for q in 0.01 contracts), plus one grid step that the
 * per-order accumulator may keep. The grid is a parameter in money units: the cent is the grid in use.
 *
 * Which fee applies: the event's override pair when both halves are set, otherwise the series'. Each pair is the latest known
 * value: its row, then the changes scheduled in (readAt − 60, now] and (for the event) the live updates received after
 * readAt − 60, all in one sequence ordered by the time each takes effect. The resolved pair is then checked, and a
 * problem holds back only the fee-based numbers (expected value, Kelly and the arbitrage flag).
 *
 * Pure: everything, the clock included, is passed in. Exact integer and `bigint` arithmetic throughout.
 */
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { EventFeeChange, KalshiEvent, Series, SeriesFeeChange } from '../kalshi/types';
import type { Level } from '../live/order-book';
import { isOld, type Read, type WithheldReason } from './types';

/** $1 in price units. */
const DOLLAR = 10_000;
const BIG_DOLLAR = 10_000n;

/** The cent grid, in money units. Kalshi's $0.0001 grid (100) can be passed instead once the account's grid is read. */
export const CENT_GRID = 10_000;

/**
 * Changes and live updates within this many seconds before a row's read are applied again: it covers Kalshi's
 * 5-second cache and any clock difference. A change already in the row, applied again, sets the same values.
 */
export const CHANGE_MARGIN = 60;

/**
 * The fee types the taker formula covers. improvedbroccoli assumes they differ only in maker fees, which aren't counted yet: Kalshi's docs
 * describe only `quadratic` and `flat` (unverified for the other two; docs/market-data.md, "Fees").
 */
export const TAKER_FEE_TYPES = ['quadratic', 'quadratic_with_maker_fees', 'quadratic_with_combo_maker_fees'] as const;
export type TakerFeeType = (typeof TAKER_FEE_TYPES)[number];

// ---- The formula and its bound ----------------------------------------------------------------------------------------

/** Refuses what the formula can't price: a count that isn't positive, a price not strictly between $0 and $1. */
function checkLevels(levels: readonly Level[]): void {
  if (levels.length === 0) throw new RangeError('fee: an order of nothing');
  for (const l of levels) checkLevel(l, 'fee');
}

/** One level: a whole, positive count (0.01 contracts) and a price strictly between $0 and $1. */
function checkLevel(l: Level, who: 'fee' | 'walk'): void {
  if (!Number.isSafeInteger(l.qty) || l.qty <= 0) throw new RangeError(`${who}: count ${l.qty} is not positive`);
  if (!Number.isSafeInteger(l.price) || l.price <= 0 || l.price >= DOLLAR) throw new RangeError(`${who}: price ${l.price} is not between $0 and $1`);
}

function checkMultiplier(m: ExactDecimal): void {
  if (m.units < 0n) throw new RangeError('fee: a negative multiplier');
  if (!Number.isSafeInteger(m.scale) || m.scale < 0) throw new RangeError('fee: a bad multiplier scale');
}

/** Σ m × 7 × c × p × (10000 − p): the levels' exact fee, over 10^(s + 6) money units. */
function feeNumerator(levels: readonly Level[], m: ExactDecimal): bigint {
  let sum = 0n;
  for (const l of levels) {
    const p = BigInt(l.price);
    sum += BigInt(l.qty) * p * (BIG_DOLLAR - p);
  }
  return m.units * 7n * sum;
}

function toSafeNumber(v: bigint): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new RangeError('fee: beyond a safe integer');
  return n;
}

/**
 * The exact fee of the levels a purchase takes, in dollars, unrounded: an exact decimal whose scale is the multiplier's plus 12.
 * The bound below is what the value numbers use. The order caps need more than it gives (a limit order's worst price, a
 * multiplier that changes while an order rests); see docs/market-data.md, "Fees".
 */
export function exactFee(levels: readonly Level[], multiplier: ExactDecimal): ExactDecimal {
  checkLevels(levels);
  checkMultiplier(multiplier);
  return { units: feeNumerator(levels, multiplier), scale: multiplier.scale + 12 };
}

/**
 * The most Kalshi can charge an order that takes these levels, in money units:
 *
 *   ⌈ Σ m × 7 × c × p × (10000 − p) / 10^(s + 6) ⌉ + q + grid
 *
 * with q the levels' total count (one $0.000001 per possible fill) and `grid` the step the order's rounding accumulator may keep
 * (the cent in use). A multiplier of 0 means no fee: the bound is 0, with no fills and no grid step.
 * Refused (a RangeError): no levels, a count that isn't positive, a price not strictly between $0 and $1, a negative multiplier.
 */
export function feeBound(levels: readonly Level[], multiplier: ExactDecimal, grid: number): number {
  checkLevels(levels);
  checkMultiplier(multiplier);
  if (!Number.isSafeInteger(grid) || grid < 0) throw new RangeError(`fee: grid ${grid}`);
  if (multiplier.units === 0n) return 0;
  const denominator = 10n ** BigInt(multiplier.scale + 6);
  const numerator = feeNumerator(levels, multiplier);
  const rounded = (numerator + denominator - 1n) / denominator; // ceiling: both are non-negative
  const fills = levels.reduce((sum, l) => sum + BigInt(l.qty), 0n);
  return toSafeNumber(rounded + fills + BigInt(grid));
}

/**
 * The levels a purchase of `quantity` (0.01 contracts) takes, best price first, or null when the levels don't reach it ("not
 * enough size"). `asks` must be best first: ascending price. Refused (a RangeError): a quantity that isn't a positive whole
 * number of 0.01 contracts, asks out of order, and a level it reaches whose count isn't positive or whose price isn't strictly
 * between $0 and $1. A zero-count level is a malformed book, not an empty one: it is refused here, not skipped.
 */
export function walkBook(asks: readonly Level[], quantity: number): Level[] | null {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new RangeError(`walk: quantity ${quantity} is not positive`);
  const taken: Level[] = [];
  let left = quantity;
  let last = -Infinity;
  for (const level of asks) {
    if (level.price < last) throw new RangeError('walk: asks are not best first');
    last = level.price;
    if (left === 0) break;
    checkLevel(level, 'walk');
    const take = Math.min(left, level.qty);
    taken.push({ price: level.price, qty: take });
    left -= take;
  }
  return left === 0 ? taken : null;
}

/** What buying a quantity costs, in money units. */
export interface PurchaseCost {
  /** 0.01 contracts. */
  quantity: number;
  /** The levels taken, best first. */
  levels: Level[];
  /** What the contracts cost before fees: Σ c × p. */
  price: number;
  /** One bound for the whole order (one accumulator). */
  feeBound: number;
  /** K: the price plus the fee bound. */
  cost: number;
}

/**
 * The cost K(q) of buying `quantity` from `asks` (best first): the price paid plus one fee bound for the whole order. Null when
 * the levels don't reach the quantity ("not enough size").
 */
export function purchaseCost(asks: readonly Level[], quantity: number, multiplier: ExactDecimal, grid: number): PurchaseCost | null {
  const levels = walkBook(asks, quantity);
  if (levels === null) return null;
  const price = toSafeNumber(levels.reduce((sum, l) => sum + BigInt(l.qty) * BigInt(l.price), 0n));
  const bound = feeBound(levels, multiplier, grid);
  return { quantity, levels, price, feeBound: bound, cost: price + bound };
}

// ---- Which fee applies -------------------------------------------------------------------------------------------------

/** A fee-change list as read: the entries improvedbroccoli could read, and how many it skipped as unreadable. */
export interface FeeChangeList<T> {
  changes: readonly T[];
  skipped: number;
}

/** A live `event_fee_update` (the feed's `fee-update`), with the core's clock when it was received. */
export interface LiveFeeUpdate {
  eventTicker: string;
  feeTypeOverride: string | null;
  feeMultiplierOverride: string | null;
  receivedAt: number;
}

export interface FeeInputs {
  /** Unix seconds. */
  now: number;
  /** The event row; its `readAt` is the later of its catalog `synced_at` and the fresh read. Null when the event isn't known. */
  event: Read<KalshiEvent> | null;
  /** The event's series row, read the same way. Null when it is missing. */
  series: Read<Series> | null;
  /** `GET /events/fee_changes` for the event (every page), or null when the read failed or hasn't been made. */
  eventFeeChanges: Read<FeeChangeList<EventFeeChange>> | null;
  /** `GET /series/fee_changes` for the series with `show_historical=true`, or null when the read failed or hasn't been made. */
  seriesFeeChanges: Read<FeeChangeList<SeriesFeeChange>> | null;
  /** Live `event_fee_update`s, in the order they were received. Updates for other events are ignored. */
  updates: readonly LiveFeeUpdate[];
}

/** A change scheduled after `now`: it doesn't apply yet, and is shown as scheduled. */
export interface ScheduledFeeChange {
  /** Whose change: the event's override pair, or the series' fee. */
  level: 'event' | 'series';
  id: string;
  scheduledTs: number;
  feeType: string | null;
  feeMultiplier: string | null;
}

/** The fee that applies now. */
export interface Fee {
  feeType: TakerFeeType;
  /** At least 0; 0 means no fee. */
  multiplier: ExactDecimal;
  /** Whether the event's override pair applied, or the series' own fee. */
  source: 'event' | 'series';
  /** The changes scheduled after `now`, in order, both levels. */
  scheduled: ScheduledFeeChange[];
}

/** The finer reason behind a withheld result's `reason`, for diagnostics: the check that stopped the fee being known. */
export type FeeProblem =
  | 'event-unknown'
  | 'series-unknown'
  | 'out-of-date'
  /** A fee-change read failed or wasn't made. */
  | 'fee-changes-unread'
  /** A fee-change read skipped an entry it couldn't read. */
  | 'fee-changes-skipped'
  /** A fee-change list read before its row, so a change between the two could be missed. */
  | 'fee-changes-older-than-row'
  | 'one-sided-override'
  | 'type-unknown'
  | 'multiplier-unknown'
  | 'flat';

/** The fee, or why it's withheld. Assignable to `Valued<Fee>`. */
export type FeeResult = { kind: 'value'; value: Fee } | { kind: 'withheld'; reason: WithheldReason; problem: FeeProblem };

interface Pair {
  feeType: string | null;
  multiplier: string | null;
}

const withheld = (reason: WithheldReason, problem: FeeProblem): FeeResult => ({ kind: 'withheld', reason, problem });

/** By `scheduledTs`, then Kalshi's `id` as text by code unit (a fixed order, not a verified one). */
function byScheduleThenId(a: { scheduledTs: number; id: string }, b: { scheduledTs: number; id: string }): number {
  if (a.scheduledTs !== b.scheduledTs) return a.scheduledTs - b.scheduledTs;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** A change applies when readAt − 60 < scheduledTs ≤ now: one exactly at readAt − 60 is already in the row; one after now is upcoming. */
const applies = (scheduledTs: number, readAt: number, now: number): boolean => scheduledTs > readAt - CHANGE_MARGIN && scheduledTs <= now;

/**
 * When a live update takes effect (inferred). It is read as effective on receipt, unless the event's fee changes were
 * re-read at or after it and list a change scheduled later than that re-read: then it applies from the earliest such time, and
 * until then the pair before it holds.
 */
function effectiveAt(update: LiveFeeUpdate, changes: Read<FeeChangeList<EventFeeChange>>, eventTicker: string): number {
  if (changes.readAt < update.receivedAt) return update.receivedAt;
  let earliest: number | null = null;
  for (const c of changes.value.changes) {
    if (c.eventTicker !== eventTicker || c.scheduledTs <= changes.readAt) continue;
    if (earliest === null || c.scheduledTs < earliest) earliest = c.scheduledTs;
  }
  return earliest ?? update.receivedAt;
}

/** One step of the event pair's history: a scheduled change (rank 0) or a live update (rank 1), at the time it takes effect. */
interface Step {
  at: number;
  rank: 0 | 1;
  /** Kalshi's change id; empty for an update. */
  id: string;
  pair: Pair;
}

/** By time; at the same second a change before an update (the update is Kalshi's word on the value now); changes by id, updates as received (the sort is stable). */
function byTimeThenRank(a: Step, b: Step): number {
  if (a.at !== b.at) return a.at - b.at;
  if (a.rank !== b.rank) return a.rank - b.rank;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Checks a resolved pair: the type must be one of the quadratic words, and the multiplier a plain decimal of at least 0. */
function checkPair(feeType: string, multiplier: string, source: 'event' | 'series', scheduled: ScheduledFeeChange[]): FeeResult {
  if (feeType === 'flat') return withheld('fee-type-not-supported', 'flat');
  if (!(TAKER_FEE_TYPES as readonly string[]).includes(feeType)) return withheld('fee-unknown', 'type-unknown');
  const m = parseExactDecimal(multiplier);
  if (m === null || m.units < 0n) return withheld('fee-unknown', 'multiplier-unknown');
  return { kind: 'value', value: { feeType: feeType as TakerFeeType, multiplier: m, source, scheduled } };
}

/** The fee type and multiplier that apply to an event's markets at `now`. */
export function resolveFee(inputs: FeeInputs): FeeResult {
  const { now, event, series, eventFeeChanges, seriesFeeChanges } = inputs;
  if (event === null) return withheld('event-unknown', 'event-unknown');
  // A missing series row, or one that isn't the event's, is "series unknown".
  if (series === null || series.value.ticker !== event.value.seriesTicker) return withheld('series-unknown', 'series-unknown');
  if (isOld(event.readAt, now) || isOld(series.readAt, now)) return withheld('out-of-date', 'out-of-date');
  if (eventFeeChanges === null || seriesFeeChanges === null) return withheld('fee-unknown', 'fee-changes-unread');
  if (eventFeeChanges.value.skipped !== 0 || seriesFeeChanges.value.skipped !== 0) return withheld('fee-unknown', 'fee-changes-skipped');
  if (eventFeeChanges.readAt < event.readAt || seriesFeeChanges.readAt < series.readAt) return withheld('fee-unknown', 'fee-changes-older-than-row');

  const eventTicker = event.value.eventTicker;
  const eventChanges = eventFeeChanges.value.changes.filter((c) => c.eventTicker === eventTicker);
  const seriesChanges = seriesFeeChanges.value.changes.filter((c) => c.seriesTicker === series.value.ticker);

  // The event's pair: the row, then its changes in the window and the live updates received after readAt − 60, in one sequence
  // by the time each takes effect. At the same second an update wins: it is applied after every change.
  const eventSteps: Step[] = [];
  for (const c of eventChanges) {
    if (applies(c.scheduledTs, event.readAt, now)) {
      eventSteps.push({ at: c.scheduledTs, rank: 0, id: c.id, pair: { feeType: c.feeTypeOverride, multiplier: c.feeMultiplierOverride } });
    }
  }
  for (const u of inputs.updates) {
    if (u.eventTicker !== eventTicker || u.receivedAt <= event.readAt - CHANGE_MARGIN) continue;
    const at = effectiveAt(u, eventFeeChanges, eventTicker);
    if (at <= now) eventSteps.push({ at, rank: 1, id: '', pair: { feeType: u.feeTypeOverride, multiplier: u.feeMultiplierOverride } });
  }
  let eventPair: Pair = { feeType: event.value.feeTypeOverride, multiplier: event.value.feeMultiplierOverride };
  for (const step of eventSteps.sort(byTimeThenRank)) eventPair = step.pair;

  // The series' pair: the row, then its changes in the window. Kalshi has no live message for series fee changes.
  let seriesPair = { feeType: series.value.feeType, multiplier: series.value.feeMultiplier };
  for (const c of [...seriesChanges].sort(byScheduleThenId)) {
    if (applies(c.scheduledTs, series.readAt, now)) seriesPair = { feeType: c.feeType, multiplier: c.feeMultiplier };
  }

  const scheduled: ScheduledFeeChange[] = [
    ...eventChanges
      .filter((c) => c.scheduledTs > now)
      .map((c): ScheduledFeeChange => ({ level: 'event', id: c.id, scheduledTs: c.scheduledTs, feeType: c.feeTypeOverride, feeMultiplier: c.feeMultiplierOverride })),
    ...seriesChanges
      .filter((c) => c.scheduledTs > now)
      .map((c): ScheduledFeeChange => ({ level: 'series', id: c.id, scheduledTs: c.scheduledTs, feeType: c.feeType, feeMultiplier: c.feeMultiplier })),
  ].sort(byScheduleThenId);

  // Both halves set: the override applies. Both null: no override. One of each: unknown.
  if (eventPair.feeType !== null && eventPair.multiplier !== null) return checkPair(eventPair.feeType, eventPair.multiplier, 'event', scheduled);
  if (eventPair.feeType !== null || eventPair.multiplier !== null) return withheld('fee-unknown', 'one-sided-override');
  return checkPair(seriesPair.feeType, seriesPair.multiplier, 'series', scheduled);
}

// ---- Waivers -----------------------------------------------------------------------------------------------------------

/**
 * When a market's fee waiver ends, while it is in the future; null otherwise. Shown, not counted: fees still count in expected
 * value, Kelly and the arbitrage flag until a real fill confirms that waived means free.
 */
export function activeWaiverEnd(feeWaiverExpirationTs: number | null, now: number): number | null {
  return feeWaiverExpirationTs !== null && feeWaiverExpirationTs > now ? feeWaiverExpirationTs : null;
}
