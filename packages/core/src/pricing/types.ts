/**
 * The pricing core's shared result types.
 *
 * The core is pure: it reads no clock, network or file of its own, and everything it needs is passed in. Results are typed, not
 * display strings; they are turned into words elsewhere. Each module may define its own detailed result shapes, but the kinds and
 * reasons below are shared, and the modules use them as they are.
 */

/** How old an event or series row may be, in seconds: at exactly this age it isn't old yet. One constant for every module. */
export const ROW_MAX_AGE = 3600;

/** Half-price units per dollar (one unit is $0.00005, half a price unit): exact reference prices, a mid between two price steps included. Fees and payouts use money units ($0.000001). */
export const HALF_UNITS_PER_DOLLAR = 20000;

/**
 * Whether an event or series row is too old: older than `ROW_MAX_AGE` seconds at `now`. Written as the
 * negation of "not old" so that a time that isn't a number (NaN) is old, never fresh. One comparison for every module.
 */
export function isOld(readAt: number, now: number): boolean {
  return !(now - readAt <= ROW_MAX_AGE);
}

/** Something read from Kalshi, and when (Unix seconds). */
export interface Read<T> {
  value: T;
  readAt: number;
}

// ---- The $1 test ----------------------------------------------------------------------------------------

/** Why a market is treated as paying a fraction. */
export type FractionReason = 'market-type' | 'notional' | 'strike-type' | 'functional-strike' | 'settlement-bounds' | 'custom-strike';

export type PayoutResult =
  | { kind: 'pays-one-dollar' }
  | { kind: 'fraction'; reason: FractionReason }
  /** A field Kalshi sent that couldn't be read: never treated as absent. `fields` names them. */
  | { kind: 'unknown'; fields: readonly string[] };

// ---- The coverage proof ---------------------------------------------------------------------------------

export type NotProvenReason =
  | 'no-fresh-event-read'
  | 'not-mutually-exclusive'
  | 'event-or-series-unknown'
  | 'skipped-markets'
  | 'market-not-one-dollar'
  | 'no-numeric-bounds'
  | 'no-tail'
  | 'no-resolution'
  | 'grid'
  | 'past-results'
  | 'created-not-listed'
  | 'session-changed'
  | 'provisional';

/** What the grid rule found: the lowest bad grid value first (exact decimal text), and which kind it is. */
export interface GridFault {
  kind: 'gap' | 'overlap' | 'no-value';
  /** The grid value, as plain decimal text; for `no-value`, absent. */
  at?: string;
  /** The market it concerns, for `no-value` and `overlap`. */
  ticker?: string;
}

/** One market's strike type and bounds as the proof read them: the proof stands only while they are unchanged. */
export interface ProofKey {
  ticker: string;
  strikeType: string | null;
  floorStrike: string | null;
  capStrike: string | null;
}

/** Why the past-results check failed: `ticker` and `value` name the first settled value that is off the grid, or, for `other-series`, `value` is the series the results were read for. */
export interface PastResultsFault {
  reason: 'off-grid' | 'too-few-events' | 'read-failed' | 'unreadable-records' | 'other-series';
  ticker?: string;
  value?: string;
}

export type ProofResult =
  /**
   * `checked` is the tickers of the markets the proof covered, and `readAt` the event read it used: it holds only
   * for that set. `keys` records each market's strike type and bounds as the proof read them.
   */
  | { kind: 'proven'; checked: string[]; readAt: number; keys: ProofKey[] }
  | { kind: 'not-proven'; reason: NotProvenReason; grid?: GridFault; tickers?: string[]; pastResults?: PastResultsFault };

// ---- Withheld numbers ---------------------------------------------------------------------------

export type WithheldReason =
  | 'not-one-dollar'
  | 'fee-unknown'
  | 'fee-type-not-supported'
  | 'event-unknown'
  | 'series-unknown'
  | 'payout-unknown'
  | 'holds-position'
  | 'out-of-date'
  | 'price-unusable'
  | 'not-proven'
  | 'skipped-markets'
  | 'positions-not-yet-known'
  | 'no-bankroll'
  | 'no-edge'
  | 'stake-below-smallest-order'
  | 'not-enough-size'
  /** There was no fresh event read to prove or price from. */
  | 'no-fresh-event-read'
  /** A value improvedbroccoli was given (a probability, a bankroll, a cap) can't be used. */
  | 'input-invalid'
  /** A market's strike fields were unreadable or contradict their type, so its range is unknown. */
  | 'bounds-unknown';

/** A number the core computed, or why it isn't shown. */
export type Valued<T> = { kind: 'value'; value: T } | { kind: 'withheld'; reason: WithheldReason };

// ---- Shared gates -----------------------------------------------------------------------------------------

/**
 * Why the $1 test holds a set of markets' numbers back, or null when every market passes: `not-one-dollar` when any pays a
 * fraction (a known fact), otherwise `payout-unknown` when any couldn't be read (unknown, not "not $1").
 */
export function payoutWithheld(payouts: Iterable<PayoutResult>): 'not-one-dollar' | 'payout-unknown' | null {
  let unknown = false;
  for (const p of payouts) {
    if (p.kind === 'fraction') return 'not-one-dollar';
    if (p.kind === 'unknown') unknown = true;
  }
  return unknown ? 'payout-unknown' : null;
}

/**
 * Whether a proof holds for exactly these markets: it is `proven`, and its `keys` equal the given ones: the same tickers, no
 * more and no fewer, in any order, each with the same strike type, floor and cap. A proof applies
 * only to the markets it checked, as they were: a strike changed after the proof voids it. A ticker named twice on either side
 * never matches. Returns a plain boolean.
 */
export function proofCovers(proof: ProofResult, markets: readonly ProofKey[]): boolean {
  if (proof.kind !== 'proven') return false;
  const given = new Map<string, ProofKey>();
  for (const m of markets) {
    if (given.has(m.ticker)) return false;
    given.set(m.ticker, m);
  }
  if (given.size !== proof.keys.length) return false;
  const seen = new Set<string>();
  for (const k of proof.keys) {
    if (seen.has(k.ticker)) return false;
    seen.add(k.ticker);
    const g = given.get(k.ticker);
    if (g === undefined || g.strikeType !== k.strikeType || g.floorStrike !== k.floorStrike || g.capStrike !== k.capStrike) return false;
  }
  return true;
}
