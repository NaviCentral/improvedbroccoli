/**
 * Fair probabilities: each market's reference price from its live book, the book %, the four methods that remove the
 * margin, and the gates that decide whether an event shows them at all.
 *
 * Exact where exactness matters: the spread comparison, the last trade's place inside the bid and the ask, and Shin's
 * R ≤ 1 test all run on integers. A mid is kept exact as `b + a` in half-units ($0.00005), a last trade as `2t`. The methods
 * themselves (the power exponent, Shin's z, the probabilities) are floats, which is fine for shown numbers; a
 * reference price becomes a float only there, as half-units ÷ 20000.
 *
 * Fair probabilities use no fee, so no fee problem can withhold them. Pure: everything, the clock included,
 * is passed in.
 */

import { DEFAULT_SETTINGS } from '@improvedbroccoli/protocol';
import type { StrikeFields } from './bounds';
import { HALF_UNITS_PER_DOLLAR, isOld, payoutWithheld, proofCovers, type PayoutResult, type ProofResult, type Valued, type WithheldReason } from './types';

/** $1 in price units ($0.0001). */
const ONE_DOLLAR = 10000;

/** The default spread threshold, 10¢ in price units, taken from the protocol's defaults so there is one copy. A spread at most this wide uses the mid. */
export const DEFAULT_SPREAD_THRESHOLD = DEFAULT_SETTINGS.spreadThreshold;

/** The power method's upper end doubles at most this many times. */
export const POWER_MAX_DOUBLINGS = 60;
/** Halvings of the power and Shin searches. */
const HALVINGS = 200;
/** The top of Shin's search interval for z. */
const SHIN_TOP = 1 - 1e-12;

// ---- The reference price ------------------------------------------------------

/** What the core knows of one market's book and state. Prices in $0.0001 units, never floats. */
export interface MarketQuote {
  /** Kalshi's status string; only `active` can be priced. */
  status: string;
  /** Whether the market's book is live: received, and not stale, resyncing or unavailable. */
  bookLive: boolean;
  /** The best YES bid; null when that side is empty. */
  bid: number | null;
  /** The best YES ask; null when that side is empty. */
  ask: number | null;
  /** The last trade price; null when there is none (never 0). */
  lastTrade: number | null;
}

/** Why a market has no reference price. */
export type NoReferenceReason =
  /** The market isn't `active` (paused, closed, determined...). */
  | 'not-active'
  /** The book isn't live. */
  | 'book-not-live'
  /** Both sides are empty, whatever the last trade. */
  | 'empty-book'
  /** The best bid is above the best ask. */
  | 'crossed'
  /** The spread is wider than the threshold and there is no last trade. */
  | 'no-last-trade'
  /** The spread is wider than the threshold and the last trade is outside the bid and the ask, or isn't strictly between $0 and $1. */
  | 'last-trade-outside'
  /** A price that isn't a whole number of units strictly between $0 and $1, or a reference that would be $0 or $1. */
  | 'out-of-range';

/** A market's reference price: exact in half-units, and as the float the methods use. */
export interface ReferencePrice {
  kind: 'price';
  /** The mid (spread at most the threshold) or the last trade (a wider spread). */
  source: 'mid' | 'last-trade';
  /** Exact, in $0.00005 units: `b + a` for a mid, `2t` for a last trade. Strictly between 0 and 20000. */
  halfUnits: number;
  /** `halfUnits / 20000`. */
  probability: number;
}

export type ReferenceResult = ReferencePrice | { kind: 'none'; reason: NoReferenceReason };

/**
 * One market's reference price. Only an active market with a live book has one. An empty side
 * reads as a $0 bid or a $1 ask, but a book with both sides empty has none. A crossed book has none. A spread at most
 * `spreadThreshold` (price units) gives the mid; a wider one gives the last trade when 0 < t < 10000 and b ≤ t ≤ a, the
 * bid and the ask included, and none otherwise.
 */
export function referencePrice(quote: MarketQuote, spreadThreshold: number = DEFAULT_SPREAD_THRESHOLD): ReferenceResult {
  checkSpreadThreshold(spreadThreshold);
  if (quote.status !== 'active') return noReference('not-active');
  if (!quote.bookLive) return noReference('book-not-live');
  const { bid, ask, lastTrade } = quote;
  if ((bid !== null && !isInsideDollar(bid)) || (ask !== null && !isInsideDollar(ask))) return noReference('out-of-range');
  if (bid === null && ask === null) return noReference('empty-book');
  const b = bid ?? 0;
  const a = ask ?? ONE_DOLLAR;
  if (b > a) return noReference('crossed');

  let source: ReferencePrice['source'];
  let halfUnits: number;
  if (a - b <= spreadThreshold) {
    source = 'mid';
    halfUnits = b + a;
  } else {
    if (lastTrade === null) return noReference('no-last-trade');
    if (!Number.isSafeInteger(lastTrade)) return noReference('out-of-range');
    if (!(lastTrade > 0 && lastTrade < ONE_DOLLAR && b <= lastTrade && lastTrade <= a)) return noReference('last-trade-outside');
    source = 'last-trade';
    halfUnits = 2 * lastTrade;
  }
  // These rules can't give $0 or $1 or beyond from valid prices; if one did, there is no reference price.
  if (!(halfUnits > 0 && halfUnits < HALF_UNITS_PER_DOLLAR)) return noReference('out-of-range');
  return { kind: 'price', source, halfUnits, probability: halfUnits / HALF_UNITS_PER_DOLLAR };
}

// ---- The book % -----------------------------------------------------------------------------------------

/** The event grid header's sums of the best bids and of the best asks, in price units (10000 is 100%), exact. */
export interface BookSums {
  /** Σb; null when any market's bid side is empty, or there are no markets. */
  bids: number | null;
  /** Σa; null when any market's ask side is empty, or there are no markets. */
  asks: number | null;
}

/** The book %: the sums of the best bids and of the best asks, not the mids. A sum with an empty side isn't shown. */
export function bookSums(quotes: ReadonlyArray<Pick<MarketQuote, 'bid' | 'ask'>>): BookSums {
  if (quotes.length === 0) return { bids: null, asks: null };
  let bids: number | null = 0;
  let asks: number | null = 0;
  for (const q of quotes) {
    bids = bids === null || q.bid === null ? null : bids + q.bid;
    asks = asks === null || q.ask === null ? null : asks + q.ask;
  }
  return { bids, asks };
}

// ---- The methods -------------------------------------------------------------------------

/** The power method's result: the exponent k and the probabilities, which sum to 1. */
export interface PowerResult {
  k: number;
  probabilities: number[];
}

/** Shin's result: z, or null when R ≤ 1 and Shin fell back to multiplicative; and the probabilities, which sum to 1. */
export interface ShinResult {
  z: number | null;
  probabilities: number[];
}

/** The worst case per side: for YES the lowest p_i of the three methods, for NO 1 − the highest. */
export interface WorstCase {
  yes: number[];
  no: number[];
}

/**
 * Multiplicative: p_i = r_i / R. Reference prices are given in half-units (each an integer strictly between 0 and 20000).
 * With fewer than two markets there are no fair probabilities: null.
 */
export function multiplicative(halfUnits: readonly number[]): number[] | null {
  if (halfUnits.length < 2) return null;
  const total = sumHalfUnits(halfUnits);
  return halfUnits.map((h) => h / total);
}

/**
 * Power (the default): p_i = r_i^k, with k > 0 such that Σp_i = 1. Bisection from a lower end of 0; the upper
 * end starts at 1 and doubles until the sum is below 1, at most 60 times (past that: null). Then 200 halvings, and each p_i
 * is divided by their sum. Null with fewer than two markets.
 */
export function power(halfUnits: readonly number[]): PowerResult | null {
  if (halfUnits.length < 2) return null;
  sumHalfUnits(halfUnits);
  const r = halfUnits.map(toProbability);
  const sumAt = (k: number): number => r.reduce((s, x) => s + x ** k, 0);
  let lo = 0;
  let hi = 1;
  for (let doublings = 0; sumAt(hi) >= 1; doublings++) {
    if (doublings === POWER_MAX_DOUBLINGS) return null;
    hi *= 2;
  }
  for (let i = 0; i < HALVINGS; i++) {
    const mid = (lo + hi) / 2;
    if (sumAt(mid) > 1) lo = mid;
    else hi = mid;
  }
  const k = (lo + hi) / 2;
  return { k, probabilities: normalized(r.map((x) => x ** k)) };
}

/**
 * Shin, as the R package `implied` defines it: p_i(z) = (√(z² + 4(1 − z) r_i² / R) − z) / (2(1 − z)), with z in [0, 1)
 * such that Σp_i = 1, found by 200 halvings of [0, 1 − 10⁻¹²], then divided by the sum. When R ≤ 1, tested exactly as
 * Σ half-units ≤ 20000, it falls back to multiplicative. Null with fewer than two markets.
 */
export function shin(halfUnits: readonly number[]): ShinResult | null {
  if (halfUnits.length < 2) return null;
  const total = sumHalfUnits(halfUnits);
  if (total <= HALF_UNITS_PER_DOLLAR) return { z: null, probabilities: halfUnits.map((h) => h / total) };
  const r = halfUnits.map(toProbability);
  const R = total / HALF_UNITS_PER_DOLLAR;
  const at = (z: number): number[] => r.map((x) => (Math.sqrt(z * z + (4 * (1 - z) * x * x) / R) - z) / (2 * (1 - z)));
  const sumAt = (z: number): number => at(z).reduce((s, p) => s + p, 0);
  let lo = 0;
  let hi = SHIN_TOP;
  for (let i = 0; i < HALVINGS; i++) {
    const mid = (lo + hi) / 2;
    if (sumAt(mid) > 1) lo = mid;
    else hi = mid;
  }
  const z = (lo + hi) / 2;
  return { z, probabilities: normalized(at(z)) };
}

/** The worst case per side over multiplicative, power and Shin. Null with fewer than two markets, or when power finds no k. */
export function worstCase(halfUnits: readonly number[]): WorstCase | null {
  const all = allMethods(halfUnits);
  return all === null ? null : worstOf(all);
}

// ---- The gates ----------------------------------------------------------------------

/** The event's choice of method (power by default). */
export type FairMethod = 'power' | 'multiplicative' | 'shin' | 'worst-case';

export const DEFAULT_FAIR_METHOD: FairMethod = 'power';

/** When the event's and series' rows were last read (the later of the catalog sync and the fresh read), and the clock. */
export interface RowAges {
  /** Null when the event isn't known. */
  eventReadAt: number | null;
  /** Null when the event's series row is missing. */
  seriesReadAt: number | null;
  /** Unix seconds. */
  now: number;
}

/**
 * The rows' gate for the fair numbers: a null event is unknown (`event-unknown`), a null series is
 * `series-unknown`, and a row read more than 3,600 seconds before `now` is old (`out-of-date`; a time that isn't a number is old).
 */
export function rowsWithheld(rows: RowAges): WithheldReason | null {
  if (rows.eventReadAt === null) return 'event-unknown';
  if (rows.seriesReadAt === null) return 'series-unknown';
  if (isOld(rows.eventReadAt, rows.now) || isOld(rows.seriesReadAt, rows.now)) return 'out-of-date';
  return null;
}

/** One market of the event, as the fair probabilities need it. */
export interface FairMarketInput extends Pick<StrikeFields, 'strikeType' | 'floorStrike' | 'capStrike'> {
  ticker: string;
  /** The market's $1 test (payout.ts). */
  payout: PayoutResult;
  quote: MarketQuote;
}

export interface FairInput {
  rows: RowAges;
  /**
   * The event's coverage proof (coverage.ts). It holds only for the markets it checked, as they were: a different set, or a
   * changed strike type or bound, is `not-proven`. A proof read more than an hour before `rows.now`
   * is `out-of-date`, whatever the rows say.
   */
  proof: ProofResult;
  /** Every market of the event. */
  markets: readonly FairMarketInput[];
  method: FairMethod;
  /** The spread threshold in price units (the setting; default 10¢, 1000). */
  spreadThreshold?: number;
}

/** One market's fair probabilities under the event's method. */
export interface FairMarket {
  ticker: string;
  reference: ReferencePrice;
  /** The probability that YES wins: p_i, or for worst-case the lowest p_i of the three methods. */
  yes: number;
  /** The probability that NO wins: 1 − p_i, or for worst-case 1 − the highest p_i of the three methods. */
  no: number;
}

export interface FairProbabilities {
  method: FairMethod;
  /** In the order given. Under every method but worst-case the `yes` values sum to 1. */
  markets: FairMarket[];
  /** The three summing methods, for showing side by side; each in the order given. */
  methods: { multiplicative: number[]; power: PowerResult; shin: ShinResult };
}

/**
 * The event's fair probabilities, or why they are withheld. They show only when the event's and
 * series' rows are known and fresh, every market passes the $1 test, the event is proven to cover every outcome (by a proof
 * that is itself fresh), and every
 * market has a reference price (active, a live book). With fewer than two markets there are none.
 */
export function fairProbabilities(input: FairInput): Valued<FairProbabilities> {
  const spreadThreshold = input.spreadThreshold ?? DEFAULT_SPREAD_THRESHOLD;
  checkSpreadThreshold(spreadThreshold);
  const rows = rowsWithheld(input.rows);
  if (rows !== null) return withheld(rows);
  const payout = payoutWithheld(input.markets.map((m) => m.payout));
  if (payout !== null) return withheld(payout);
  if (input.proof.kind !== 'proven' || !proofCovers(input.proof, input.markets)) return withheld('not-proven');
  if (isOld(input.proof.readAt, input.rows.now)) return withheld('out-of-date');
  // A proven event has both tails, so at least two markets; fewer means the inputs disagree with the proof.
  if (input.markets.length < 2) return withheld('not-proven');

  const references: ReferencePrice[] = [];
  for (const m of input.markets) {
    const ref = referencePrice(m.quote, spreadThreshold);
    if (ref.kind !== 'price') return withheld('price-unusable');
    references.push(ref);
  }
  const all = allMethods(references.map((r) => r.halfUnits));
  if (all === null) return withheld('price-unusable');

  const worst = input.method === 'worst-case' ? worstOf(all) : null;
  const chosen =
    input.method === 'multiplicative' ? all.multiplicative : input.method === 'shin' ? all.shin.probabilities : all.power.probabilities;
  const markets = input.markets.map((m, i): FairMarket => {
    const yes = worst ? at(worst.yes, i) : at(chosen, i);
    const no = worst ? at(worst.no, i) : 1 - yes;
    return { ticker: m.ticker, reference: at(references, i), yes, no };
  });
  return { kind: 'value', value: { method: input.method, markets, methods: all } };
}

// ---- Helpers --------------------------------------------------------------------------------------------------------

interface AllMethods {
  multiplicative: number[];
  power: PowerResult;
  shin: ShinResult;
}

function allMethods(halfUnits: readonly number[]): AllMethods | null {
  const m = multiplicative(halfUnits);
  const p = power(halfUnits);
  const s = shin(halfUnits);
  return m === null || p === null || s === null ? null : { multiplicative: m, power: p, shin: s };
}

function worstOf(all: AllMethods): WorstCase {
  const yes: number[] = [];
  const no: number[] = [];
  all.multiplicative.forEach((m, i) => {
    const p = at(all.power.probabilities, i);
    const s = at(all.shin.probabilities, i);
    yes.push(Math.min(m, p, s));
    no.push(1 - Math.max(m, p, s));
  });
  return { yes, no };
}

/** Σ half-units, exact; refuses a reference price that isn't an integer strictly between $0 and $1. */
function sumHalfUnits(halfUnits: readonly number[]): number {
  let total = 0;
  for (const h of halfUnits) {
    if (!Number.isSafeInteger(h) || h <= 0 || h >= HALF_UNITS_PER_DOLLAR) {
      throw new RangeError(`a reference price must be whole half-units strictly between 0 and ${HALF_UNITS_PER_DOLLAR}: ${h}`);
    }
    total += h;
  }
  return total;
}

function toProbability(halfUnits: number): number {
  return halfUnits / HALF_UNITS_PER_DOLLAR;
}

function normalized(values: readonly number[]): number[] {
  const sum = values.reduce((s, v) => s + v, 0);
  return values.map((v) => v / sum);
}

function isInsideDollar(price: number): boolean {
  return Number.isSafeInteger(price) && price > 0 && price < ONE_DOLLAR;
}

function checkSpreadThreshold(threshold: number): void {
  if (!Number.isSafeInteger(threshold) || threshold < 0) throw new RangeError(`the spread threshold must be whole price units, at least 0: ${threshold}`);
}

function noReference(reason: NoReferenceReason): ReferenceResult {
  return { kind: 'none', reason };
}

function withheld<T>(reason: WithheldReason): Valued<T> {
  return { kind: 'withheld', reason };
}

/** An array element the index is known to hold (`noUncheckedIndexedAccess`). */
function at<T>(values: readonly T[], i: number): T {
  const v = values[i];
  if (v === undefined) throw new RangeError(`index ${i} out of range`);
  return v;
}
