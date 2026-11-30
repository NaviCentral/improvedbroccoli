/**
 * Threshold events:
 * events whose markets are "above X" (or "below X") at several strikes. They never prove coverage, so they get no fair
 * probabilities; they get a ladder of each strike's reference price, with no margin removed, and a distribution from the
 * differences between neighbouring strikes, drawn as the least-squares monotone fit when prices are out of order. This
 * module also gives the outcomes a payoff is defined on, for the payoff preview's legs.
 *
 * Bounds are exact decimals, compared exactly (`kalshi/decimal.ts`), never rounded. The fit runs exactly on half-units
 * (integers), so which strikes pool doesn't depend on float rounding; the probabilities it gives are floats, which is
 * fine for shown numbers.
 *
 * Pure: everything, the clock included, is passed in.
 */

import { compareExact, parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import { strikeBounds, type Bound, type StrikeFields, type StrikeRange } from './bounds';
import { DEFAULT_SPREAD_THRESHOLD, referencePrice, rowsWithheld, type MarketQuote, type ReferenceResult, type RowAges } from './fair';
import { HALF_UNITS_PER_DOLLAR, payoutWithheld, proofCovers, type PayoutResult, type ProofResult, type Valued, type WithheldReason } from './types';

// ---- Ranges --------------------------------------------------------------------

/** The strike fields a market's bounds are read from (bounds.ts, the one bounds function the coverage proof shares). */
export type { StrikeFields };

/** One end of a range of the measured value: the bound as exact decimal text, and whether the range includes it. */
export interface RangeEnd {
  value: string;
  inclusive: boolean;
}

/** A range of the measured value. A null end is unbounded (−∞ below, ∞ above). */
export interface ValueRange {
  lower: RangeEnd | null;
  upper: RangeEnd | null;
}

// ---- The definition -----------------------------------------------------------------------

/** "Above X" (`greater`, `greater_or_equal`) or "below X" (`less`, `less_or_equal`). */
export type Direction = 'above' | 'below';

type OneSided = 'greater' | 'greater_or_equal' | 'less' | 'less_or_equal';

/** The fields `thresholdDirection` reads: the strikes, and the `custom_strike` text that says what is measured. */
export interface ThresholdStrikeFields extends StrikeFields {
  customStrike: string | null;
}

function directionOf(strikeType: string | null): Direction | null {
  if (strikeType === 'greater' || strikeType === 'greater_or_equal') return 'above';
  if (strikeType === 'less' || strikeType === 'less_or_equal') return 'below';
  return null;
}

/**
 * Whether these markets make a threshold event, and its direction: the event isn't mutually exclusive, and
 * every market is one-sided in the same direction, with a bound that is numeric or unreadable. A bound is unreadable when
 * Kalshi sent it as text that isn't a number, or the hub marked its field: the market is still one-sided, so the event is
 * still a threshold event, but its numbers are held back (`bounds-unknown`). Null, "not a threshold event", when a
 * market's strike type isn't known to be one-sided in that direction (a `strike_type` mark included), its required bound is
 * missing, or its bounds contradict its type; and with no markets.
 *
 * Every market must also measure the same thing: the markets' `custom_strike` is the same JSON object (compared
 * as parsed JSON, so key order doesn't matter), or none of them has one. Markets for different players or teams carry
 * structured targets in `custom_strike`; they are not one measure, and a "ladder" of them would show a false figure. A
 * `custom_strike` that isn't a JSON object, or that the hub marked unreadable, rules the event out.
 */
export function thresholdDirection(mutuallyExclusive: boolean, markets: readonly ThresholdStrikeFields[]): Direction | null {
  if (mutuallyExclusive || markets.length === 0) return null;
  let direction: Direction | null = null;
  let measure: string | null | undefined; // undefined: no market seen yet
  for (const m of markets) {
    const key = measureKey(m);
    if (key === undefined || (measure !== undefined && key !== measure)) return null;
    measure = key;
    const d = directionOf(m.strikeType);
    if (d === null || (direction !== null && d !== direction) || m.unreadable.includes('strike_type') || !oneSidedBounds(d, m)) return null;
    direction = d;
  }
  return direction;
}

/** The market's `custom_strike` as a canonical key (object keys in a fixed order), null for none, undefined when unreadable. */
function measureKey(m: ThresholdStrikeFields): string | null | undefined {
  if (m.unreadable.includes('custom_strike')) return undefined;
  if (m.customStrike === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(m.customStrike);
  } catch {
    return undefined;
  }
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? canonicalJson(v) : undefined;
}

function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const entries = Object.entries(v).sort(([a], [b]) => compareCodeUnits(a, b));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Whether a market of this direction has numeric bounds, or bounds that are only unreadable: not missing, not contradicting its type. */
function oneSidedBounds(direction: Direction, m: StrikeFields): boolean {
  if (strikeBounds(m) !== null) return true;
  const required = direction === 'above' ? m.floorStrike : m.capStrike;
  const other = direction === 'above' ? m.capStrike : m.floorStrike;
  const marked = m.unreadable.some((f) => f === 'floor_strike' || f === 'cap_strike');
  // A readable bound on the wrong side contradicts the type, so it isn't a threshold market, marked or not.
  if (other !== null && parseExactDecimal(other) !== null) return false;
  if (marked) return true;
  return required !== null; // text that doesn't parse (the bound, or the other side's) is unreadable; a missing bound is not
}

// ---- The ladder and the distribution --------------------------------------------------------------------

/** One market of a threshold event. */
export interface ThresholdMarket extends ThresholdStrikeFields {
  ticker: string;
  /** The market's $1 test (payout.ts). */
  payout: PayoutResult;
  quote: MarketQuote;
}

export interface ThresholdInput {
  rows: RowAges;
  mutuallyExclusive: boolean;
  /**
   * How many markets the fresh event read left out (`EventWithMarkets.skipped`). Null when there is no fresh read (catalog
   * rows only), so whether any were left out isn't known: held back like a skipped market.
   */
  skipped: number | null;
  /** Every market of the event. */
  markets: readonly ThresholdMarket[];
  /** The spread threshold in price units (the setting; default 10¢, 1000). */
  spreadThreshold?: number;
}

/** One strike of the ladder. */
export interface LadderRow {
  ticker: string;
  strikeType: OneSided;
  /** The strike, as exact decimal text. */
  bound: string;
  /** The probability that the measure ends in the market's YES range: its reference price, with no margin removed, or why it has none. */
  reference: ReferenceResult;
}

/** One bin of the distribution. */
export interface Bin {
  range: ValueRange;
  /** The bin's probability from the monotone fit (the raw difference wherever nothing was pooled). */
  probability: number;
  /** The difference of the raw prices, before the fit; negative between a flagged pair. */
  raw: number;
  /** True when the range holds no value: the bin between two duplicate markets. */
  empty: boolean;
}

/** A flagged adjacent pair of the ladder, in ladder order. Prices out of order are flagged, never called arbitrage. */
export type LadderFlag =
  /** An adjacent violation of the raw prices (for "above", a higher strike priced above a lower one), with its raw difference, which is negative. */
  | { kind: 'out-of-order'; tickers: [string, string]; rawDifference: number }
  /** Two markets with the same bound and the same type: the bin between them is empty. */
  | { kind: 'duplicate'; tickers: [string, string] };

/** A run of strikes the fit pooled into one probability. */
export interface PooledBlock {
  tickers: string[];
  /** The fitted probability every member's YES range gets. */
  probability: number;
}

export interface Distribution {
  direction: Direction;
  /** True when the fit changed any price: then the distribution is labelled as adjusted. */
  adjusted: boolean;
  /** Each strike's fitted probability, in ladder order: non-increasing for "above", non-decreasing for "below". */
  fitted: number[];
  /** The ladder's n + 1 bins, from −∞ upward. Their probabilities sum to 1. */
  bins: Bin[];
  flags: LadderFlag[];
  /** The fit's blocks in which some member's price changed. A pooled block changes the bins around all its members. Duplicates priced alike aren't pooled. */
  pooled: PooledBlock[];
}

export interface ThresholdView {
  direction: Direction;
  /** One row per strike, ordered by bound. */
  ladder: Valued<LadderRow[]>;
  distribution: Valued<Distribution>;
}

/**
 * A threshold event's ladder and distribution, or null when the markets don't make a threshold event.
 *
 * Both are held back unless the event's and series' rows are known and fresh, every market passes the $1 test, every
 * market's bounds are readable (`bounds-unknown`), and there is a fresh event read (`no-fresh-event-read`) that left no market
 * out (`skipped-markets`). A strike with no reference price shows none in its row and
 * leaves no distribution, since the bins on each side of it can't be told apart.
 */
export function thresholdView(input: ThresholdInput): ThresholdView | null {
  const direction = thresholdDirection(input.mutuallyExclusive, input.markets);
  if (direction === null) return null;
  const spreadThreshold = input.spreadThreshold ?? DEFAULT_SPREAD_THRESHOLD;
  const reason = ladderWithheld(input);
  if (reason !== null) return { direction, ladder: withheld(reason), distribution: withheld(reason) };

  const cuts = ladderOrder(direction, input.markets);
  const rows = cuts.map(
    (c): LadderRow => ({
      ticker: c.market.ticker,
      strikeType: c.market.strikeType as OneSided,
      bound: c.text,
      reference: referencePrice(c.market.quote, spreadThreshold),
    }),
  );
  return { direction, ladder: { kind: 'value', value: rows }, distribution: distributionOf(direction, cuts, rows) };
}

function ladderWithheld(input: ThresholdInput): WithheldReason | null {
  const rows = rowsWithheld(input.rows);
  if (rows !== null) return rows;
  const payout = payoutWithheld(input.markets.map((m) => m.payout));
  if (payout !== null) return payout;
  // Unreadable is never absent: the strikes can't be ordered, so nothing is shown.
  if (input.markets.some((m) => strikeBounds(m) === null)) return 'bounds-unknown';
  if (input.skipped === null) return 'no-fresh-event-read';
  if (input.skipped !== 0) return 'skipped-markets'; // `!== 0`, so a count that isn't a number fails safe
  return null;
}

/**
 * A strike, as a cut of the line. `below` is the part of the line under the cut: for "above" X, everything outside the YES
 * range; for "below" X, the YES range itself. `includesCut` says whether X itself is in that part. Down the ladder the
 * parts grow, so their probabilities must not fall.
 */
interface Cut {
  market: ThresholdMarket;
  bound: ExactDecimal;
  text: string;
  includesCut: boolean;
}

/**
 * The ladder's order: by bound, and at an equal bound `greater_or_equal` before `greater` ("above") or `less` before
 * `less_or_equal` ("below"), so that the parts under the cuts grow. Duplicates go by ticker, so the order never depends
 * on the order the markets arrive in.
 */
function ladderOrder(direction: Direction, markets: readonly ThresholdMarket[]): Cut[] {
  const cuts = markets.map((market): Cut => {
    const r = strikeBounds(market);
    const end = direction === 'above' ? r?.lower : r?.upper;
    if (!end) throw new Error('a threshold market without its bound'); // thresholdDirection has checked every market
    return { market, bound: end.value, text: end.text, includesCut: direction === 'above' ? !end.inclusive : end.inclusive };
  });
  return cuts.sort(
    (a, b) =>
      compareExact(a.bound, b.bound) ||
      Number(a.includesCut) - Number(b.includesCut) ||
      compareCodeUnits(a.market.ticker, b.market.ticker),
  );
}

function isDuplicate(a: Cut, b: Cut): boolean {
  return compareExact(a.bound, b.bound) === 0 && a.includesCut === b.includesCut;
}

function distributionOf(direction: Direction, cuts: readonly Cut[], rows: readonly LadderRow[]): Valued<Distribution> {
  const halfUnits: number[] = [];
  for (const row of rows) {
    if (row.reference.kind !== 'price') return withheld('price-unusable');
    halfUnits.push(row.reference.halfUnits);
  }
  const n = cuts.length;
  // The probability of the part under each cut, in half-units: what must not fall down the ladder.
  const under = halfUnits.map((h) => (direction === 'above' ? HALF_UNITS_PER_DOLLAR - h : h));

  // Pool-adjacent-violators, equal weights, exact: blocks of (sum, count), merged while one's mean exceeds the next's.
  // Duplicates cover the same range, so their probabilities can only be equal: each run of them enters as one block.
  const blocks: Block[] = [];
  for (let i = 0; i < n; ) {
    const block: Block = { start: i, end: i, sum: at(under, i), count: 1 };
    while (block.end + 1 < n && isDuplicate(at(cuts, block.end), at(cuts, block.end + 1))) {
      block.end += 1;
      block.sum += at(under, block.end);
      block.count += 1;
    }
    i = block.end + 1;
    blocks.push(block);
    for (;;) {
      const b = blocks[blocks.length - 1];
      const a = blocks[blocks.length - 2];
      if (a === undefined || b === undefined || a.sum * b.count <= b.sum * a.count) break;
      blocks.splice(blocks.length - 2, 2, { start: a.start, end: b.end, sum: a.sum + b.sum, count: a.count + b.count });
    }
  }
  // Each strike's fitted part under its cut, as an exact fraction of half-units.
  const fit: Fraction[] = [];
  for (const b of blocks) for (let i = b.start; i <= b.end; i++) fit.push({ num: b.sum, den: b.count });
  const adjusted = under.some((u, i) => u * at(fit, i).den !== at(fit, i).num);

  // Bins from −∞ upward: under the first cut, between neighbouring cuts, and above the last.
  const zero: Fraction = { num: 0, den: 1 };
  const all: Fraction = { num: HALF_UNITS_PER_DOLLAR, den: 1 };
  const bins: Bin[] = [];
  for (let j = 0; j <= n; j++) {
    const lowerCut = j > 0 ? at(cuts, j - 1) : null;
    const upperCut = j < n ? at(cuts, j) : null;
    const range: ValueRange = {
      lower: lowerCut && { value: lowerCut.text, inclusive: !lowerCut.includesCut },
      upper: upperCut && { value: upperCut.text, inclusive: upperCut.includesCut },
    };
    const rawBelow = j > 0 ? at(under, j - 1) : 0;
    const rawAbove = j < n ? at(under, j) : HALF_UNITS_PER_DOLLAR;
    bins.push({
      range,
      probability: difference(j < n ? at(fit, j) : all, j > 0 ? at(fit, j - 1) : zero),
      raw: (rawAbove - rawBelow) / HALF_UNITS_PER_DOLLAR,
      empty: lowerCut !== null && upperCut !== null && isEmpty(lowerCut, upperCut),
    });
  }

  const flags: LadderFlag[] = [];
  for (let j = 0; j + 1 < n; j++) {
    const a = at(cuts, j);
    const b = at(cuts, j + 1);
    const tickers: [string, string] = [a.market.ticker, b.market.ticker];
    if (isDuplicate(a, b)) flags.push({ kind: 'duplicate', tickers });
    else if (at(under, j) > at(under, j + 1)) {
      flags.push({ kind: 'out-of-order', tickers, rawDifference: (at(under, j + 1) - at(under, j)) / HALF_UNITS_PER_DOLLAR });
    }
  }

  const yesOf = (f: Fraction): number => {
    const p = f.num / (f.den * HALF_UNITS_PER_DOLLAR);
    return direction === 'above' ? 1 - p : p;
  };
  // Only blocks where the fit moved a member's price: duplicates priced alike are one block but nothing was pooled.
  const pooled = blocks
    .filter((b) => b.count > 1 && under.slice(b.start, b.end + 1).some((u) => u * b.count !== b.sum))
    .map((b): PooledBlock => ({
      tickers: cuts.slice(b.start, b.end + 1).map((c) => c.market.ticker),
      probability: yesOf({ num: b.sum, den: b.count }),
    }));

  return { kind: 'value', value: { direction, adjusted, fitted: fit.map(yesOf), bins, flags, pooled } };
}

interface Block {
  start: number;
  end: number;
  sum: number;
  count: number;
}

/** A non-negative fraction of half-units, num / den. */
interface Fraction {
  num: number;
  den: number;
}

/** (a − b) in dollars, from exact fractions of half-units: one float division at the end. */
function difference(a: Fraction, b: Fraction): number {
  return (a.num * b.den - b.num * a.den) / (a.den * b.den * HALF_UNITS_PER_DOLLAR);
}

/** Whether the bin between two neighbouring cuts holds no value: equal bounds, unless it is the single point X. */
function isEmpty(lower: Cut, upper: Cut): boolean {
  return compareExact(lower.bound, upper.bound) === 0 && !(!lower.includesCut && upper.includesCut);
}

// ---- The outcomes a payoff is defined on ----------------------------------

/** One outcome: a piece of the line on which every payoff is constant, and the markets whose YES range holds it. */
export interface Outcome {
  range: ValueRange;
  /** The markets that resolve YES on this piece, by ticker, in code-unit order; empty where none does. */
  yes: string[];
}

/**
 * The pieces the markets' ranges cut the line into: the distinct bounds as single points and the open
 * intervals between and beyond them, each noting which markets' YES ranges hold it, with neighbouring pieces held by the
 * same markets merged. No resolution is needed. Null when any market has no numeric bounds.
 */
export function outcomePieces(markets: ReadonlyArray<StrikeFields & { ticker: string }>): Outcome[] | null {
  const ranges: Array<{ ticker: string; range: StrikeRange }> = [];
  const bounds: Bound[] = [];
  for (const m of markets) {
    const range = strikeBounds(m);
    if (range === null) return null;
    ranges.push({ ticker: m.ticker, range });
    if (range.lower) bounds.push(range.lower);
    if (range.upper) bounds.push(range.upper);
  }
  bounds.sort((a, b) => compareExact(a.value, b.value));
  const distinct = bounds.filter((b, i) => i === 0 || compareExact(at(bounds, i - 1).value, b.value) !== 0);
  // The ranges in ticker order, so each piece's `yes` list comes out in order: a ladder of hundreds has twice as many pieces to fill.
  const byTicker = [...ranges].sort((a, b) => compareCodeUnits(a.ticker, b.ticker));

  // Elementary pieces in order: (−∞, b1), {b1}, (b1, b2), {b2}, …, {bk}, (bk, ∞).
  const pieces: Outcome[] = [];
  const add = (range: ValueRange, holds: (r: StrikeRange) => boolean): void => {
    const yes = byTicker.filter((x) => holds(x.range)).map((x) => x.ticker);
    const last = pieces[pieces.length - 1];
    if (last !== undefined && sameTickers(last.yes, yes)) last.range = { lower: last.range.lower, upper: range.upper };
    else pieces.push({ range, yes });
  };
  for (let i = 0; i <= distinct.length; i++) {
    const below = i > 0 ? at(distinct, i - 1) : null;
    const above = i < distinct.length ? at(distinct, i) : null;
    add({ lower: below && { value: below.text, inclusive: false }, upper: above && { value: above.text, inclusive: false } }, (r) =>
      holdsInterval(r, below?.value ?? null, above?.value ?? null),
    );
    if (above !== null) {
      const point = { value: above.text, inclusive: true };
      add({ lower: point, upper: point }, (r) => holdsPoint(r, above.value));
    }
  }
  return pieces;
}

/** The payoff preview's markets: on a proven event every market of the event, otherwise the markets in the preview. */
export interface PreviewMarket extends ThresholdStrikeFields {
  ticker: string;
  /** The market's $1 test (payout.ts). */
  payout: PayoutResult;
}

export interface PreviewInput {
  /** The event's coverage proof (coverage.ts). A proven one holds only for the markets it checked, as they were: a different set or a changed strike is `not-proven`. */
  proof: ProofResult;
  mutuallyExclusive: boolean;
  /** The preview's markets: all of the event's, or the ones the owner picked. */
  markets: readonly PreviewMarket[];
  /**
   * Every market of the event, which decides whether it is a threshold event and its direction: the preview's own
   * markets may be only some of them, and a subset can look one-sided when the event is not.
   */
  eventMarkets: readonly ThresholdStrikeFields[];
  /**
   * The event's direction as `thresholdDirection` judges `mutuallyExclusive` and `eventMarkets`, when the caller has worked it out
   * already: a ladder's preset cards judge one event for hundreds of lines an update (2026-11-26). Left out, it is judged here.
   */
  direction?: Direction | null;
}

/**
 * The outcomes a payoff is defined on, for the preview's legs. Every market must pass the $1 test.
 * On a proven bracket event the outcomes are its markets, ordered by range. On a threshold event (not mutually exclusive,
 * every market of the event one-sided in one direction, judged from `eventMarkets`) they are the pieces the ranges of the
 * preview's markets cut the line into; a preview market whose bound is unreadable gives `bounds-unknown`. Any other event has
 * none (`not-proven`).
 */
export function previewOutcomes(input: PreviewInput): Valued<Outcome[]> {
  const payout = payoutWithheld(input.markets.map((m) => m.payout));
  if (payout !== null) return withheld(payout);
  if (input.proof.kind === 'proven') {
    // A proof holds only for the markets it checked.
    if (!proofCovers(input.proof, input.markets)) return withheld('not-proven');
    const outcomes: Array<{ exact: StrikeRange; outcome: Outcome }> = [];
    for (const m of input.markets) {
      const exact = strikeBounds(m);
      if (exact === null) return withheld('not-proven'); // a proven event's markets all have numeric bounds
      outcomes.push({ exact, outcome: { range: publicRange(exact), yes: [m.ticker] } });
    }
    outcomes.sort((a, b) => compareLower(a.exact.lower, b.exact.lower) || compareUpper(a.exact.upper, b.exact.upper));
    return { kind: 'value', value: outcomes.map((o) => o.outcome) };
  }
  const direction = input.direction !== undefined ? input.direction : thresholdDirection(input.mutuallyExclusive, input.eventMarkets);
  if (direction === null) return withheld('not-proven');
  // The preview's markets must be of the event's direction, and have numeric bounds.
  if (input.markets.some((m) => directionOf(m.strikeType) !== direction)) return withheld('not-proven');
  if (input.markets.some((m) => strikeBounds(m) === null)) return withheld('bounds-unknown');
  const pieces = outcomePieces(input.markets);
  return pieces === null ? withheld('not-proven') : { kind: 'value', value: pieces };
}

// ---- Helpers --------------------------------------------------------------------------------------------------------

function holdsPoint(r: StrikeRange, v: ExactDecimal): boolean {
  if (r.lower) {
    const c = compareExact(v, r.lower.value);
    if (c < 0 || (c === 0 && !r.lower.inclusive)) return false;
  }
  if (r.upper) {
    const c = compareExact(v, r.upper.value);
    if (c > 0 || (c === 0 && !r.upper.inclusive)) return false;
  }
  return true;
}

/**
 * Whether a range holds the open interval (a, b) between two neighbouring distinct bounds (null: −∞ or ∞). No bound lies
 * strictly inside the interval, so the range holds all of it or none of it.
 */
function holdsInterval(r: StrikeRange, a: ExactDecimal | null, b: ExactDecimal | null): boolean {
  if (r.lower && (a === null || compareExact(r.lower.value, a) > 0)) return false;
  if (r.upper && (b === null || compareExact(r.upper.value, b) < 0)) return false;
  return true;
}

/** Lower ends in order along the line: −∞ first, then by value, an inclusive end before an exclusive one. */
function compareLower(a: Bound | null, b: Bound | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
  return compareExact(a.value, b.value) || Number(b.inclusive) - Number(a.inclusive);
}

/** Upper ends in order along the line: by value, an exclusive end before an inclusive one, then ∞ last. */
function compareUpper(a: Bound | null, b: Bound | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return compareExact(a.value, b.value) || Number(a.inclusive) - Number(b.inclusive);
}

function publicRange(r: StrikeRange): ValueRange {
  const end = (e: Bound | null): RangeEnd | null => e && { value: e.text, inclusive: e.inclusive };
  return { lower: end(r.lower), upper: end(r.upper) };
}

function sameTickers(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

/** JavaScript's default string order, by UTF-16 code unit, not a locale's. */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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
