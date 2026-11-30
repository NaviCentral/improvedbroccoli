/**
 * The coverage proof: whether a bracket event's markets cover every outcome, exactly once.
 *
 * The proof gates the fair probabilities, the arbitrage flag and the dropping of the "if none of these" row, so it is safety
 * code: every gate fails safe, and every comparison is exact (`bigint`, never a float). It is pure: the fresh
 * event read, the series row, each market's $1-test result (payout.ts), the resolutions file, the past results (read by
 * reads.ts), the created-ticker list and the session change all come in as inputs, the clock included.
 *
 * Bounds: `between` is [floor, cap], `greater` (floor, ∞), `greater_or_equal` [floor, ∞), `less` (−∞, cap) and
 * `less_or_equal` (−∞, cap] (bounds.ts). Bounds are never rounded: each grid value is tested against each market's exact bounds.
 */
import { parseExactDecimal, toPlainDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { IsProvisional } from '../kalshi/types';
import { strikeBounds, type Bound, type StrikeFields as BoundsFields, type StrikeRange } from './bounds';
import type { PastResults } from './reads';
import { resolutionFor, type Resolutions } from './resolutions';
import { isOld, type GridFault, type NotProvenReason, type PastResultsFault, type PayoutResult, type ProofResult, type Read } from './types';

/**
 * How many distinct settled events the past-results check needs. Here, not in reads.ts, so that this module
 * doesn't pull in the client; reads.ts imports it, so the request it makes and the check can't drift apart.
 */
export const PAST_RESULTS_EVENTS = 10;

// ---- Bounds per `strike_type` -----------------------------------------------------------------------------------------

export type { Bound };

/** A market's YES range (bounds.ts) with its ticker. A null end is unbounded: a null `lower` is a lower tail, a null `upper` an upper one. */
export interface MarketBounds extends StrikeRange {
  ticker: string;
}

/** The strike fields the bounds are read from: the row with the hub's merged live strikes on top. */
export interface StrikeFields extends BoundsFields {
  ticker: string;
}

/** A market's numeric bounds, or null when it has none: bounds.ts's function, with the ticker. */
function marketBounds(m: StrikeFields): MarketBounds | null {
  const r = strikeBounds(m);
  return r === null ? null : { ticker: m.ticker, ...r };
}

// ---- The grid rule ----------------------------------------------------------------------------------------

/** What the grid rule found. */
export interface GridReport {
  /**
   * The lowest grid value held by no market (a gap) or by more than one (an overlap); otherwise a market whose range holds
   * no grid value (no-value); null when the rule passes. Gaps and overlaps are reported before a no-value.
   */
  fault: GridFault | null;
  /** The markets the fault concerns, in input order: for an overlap, every market holding the value; for no-value, every market holding none. */
  tickers: string[];
  /** Every market whose range holds no grid value, in input order, whatever the fault. */
  noValue: string[];
  /** The checked range, *g*lo to *g*hi, as plain decimal text; null with no market. */
  from: string | null;
  to: string | null;
}

/** ⌊a / b⌋ for b > 0: `bigint` division truncates toward zero, so a negative inexact quotient is one too high. */
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n ? q - 1n : q;
}

/** ⌈a / b⌉ for b > 0. */
function ceilDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a > 0n ? q + 1n : q;
}

/** An exact decimal's units at a larger scale. */
function atScale(d: ExactDecimal, scale: number): bigint {
  return d.units * 10n ** BigInt(scale - d.scale);
}

/** Units at a scale as plain decimal text, without trailing zeros (`4024.99`, `-11`, `0`). */
function textOf(units: bigint, scale: number): string {
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, '0');
  const body = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return toPlainDecimal(units < 0n ? `-${body}` : body) ?? body;
}

interface ScaledEnd {
  at: bigint;
  inclusive: boolean;
}

/**
 * Checks the grid rule: every grid value *k* × *r* from one step below the lowest bound (*g*lo, the largest grid value
 * strictly below it) to one step above the highest (*g*hi) must lie in exactly one market's range.
 *
 * Only the grid values next to a bound are checked: *g*lo, *g*hi, and for each bound B, ⌊B ÷ r⌋ × r and one step either
 * side, within *g*lo to *g*hi. Which markets hold a value changes only across a bound, so every run of values with the same
 * markets holds a checked value, and the result equals checking every grid value (the property test compares the two).
 */
export function checkGrid(markets: readonly MarketBounds[], resolution: ExactDecimal): GridReport {
  if (resolution.units <= 0n) throw new RangeError('checkGrid: the resolution must be greater than 0');
  let scale = resolution.scale;
  for (const m of markets) for (const b of [m.lower, m.upper]) if (b) scale = Math.max(scale, b.value.scale);
  const R = atScale(resolution, scale);
  const end = (b: Bound | null): ScaledEnd | null => (b ? { at: atScale(b.value, scale), inclusive: b.inclusive } : null);
  const scaled = markets.map((m) => ({ ticker: m.ticker, lower: end(m.lower), upper: end(m.upper) }));

  const bounds: bigint[] = [];
  for (const m of scaled) for (const b of [m.lower, m.upper]) if (b) bounds.push(b.at);
  if (bounds.length === 0) return { fault: { kind: 'gap' }, tickers: [], noValue: [], from: null, to: null }; // no market: nothing is covered
  const L = bounds.reduce((a, b) => (b < a ? b : a));
  const H = bounds.reduce((a, b) => (b > a ? b : a));
  const kLo = ceilDiv(L, R) - 1n;
  const kHi = floorDiv(H, R) + 1n;

  const ks = new Set<bigint>([kLo, kHi]);
  for (const B of bounds) {
    const k = floorDiv(B, R);
    for (const c of [k - 1n, k, k + 1n]) if (c >= kLo && c <= kHi) ks.add(c);
  }
  const checked = [...ks].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const holds = (m: (typeof scaled)[number], g: bigint): boolean =>
    (m.lower === null || g > m.lower.at || (m.lower.inclusive && g === m.lower.at)) &&
    (m.upper === null || g < m.upper.at || (m.upper.inclusive && g === m.upper.at));

  const held = scaled.map(() => false);
  let fault: GridFault | null = null;
  let tickers: string[] = [];
  for (const k of checked) {
    const g = k * R;
    const holders: string[] = [];
    scaled.forEach((m, i) => {
      if (holds(m, g)) {
        holders.push(m.ticker);
        held[i] = true;
      }
    });
    if (fault === null && holders.length !== 1) {
      fault = holders.length === 0 ? { kind: 'gap', at: textOf(g, scale) } : { kind: 'overlap', at: textOf(g, scale), ticker: holders[0] };
      tickers = holders;
    }
  }
  const noValue = scaled.filter((_, i) => !held[i]).map((m) => m.ticker);
  if (fault === null && noValue.length > 0) {
    fault = { kind: 'no-value', ticker: noValue[0] };
    tickers = noValue;
  }
  return { fault, tickers, noValue, from: textOf(kLo * R, scale), to: textOf(kHi * R, scale) };
}

// ---- The past-results check ---------------------------------------------------------

export type PastResultsCheck =
  | { ok: true; events: number }
  | { ok: false; why: 'read-failed' }
  /** A request left out market records it couldn't read: they could hide a value off the grid. */
  | { ok: false; why: 'unreadable-records'; skipped: number }
  /** A settled value that isn't an exact multiple of the resolution, or that doesn't parse: the first one met. */
  | { ok: false; why: 'off-grid'; ticker: string; value: string }
  | { ok: false; why: 'too-few-events'; events: number };

/** A settled market with no value (null or empty): skipped by the past-results check. Shared with reads.ts. */
export const isEmpty = (v: string | null): boolean => v === null || v === '';

/**
 * The past-results check: every settled value lies on the grid (value ÷ *r* is a whole number, exactly), and the values come
 * from at least 10 distinct events, told apart by `eventTicker`. Markets are de-duplicated by ticker across the two tiers
 * (the first copy, the live tier's, is kept) before events are counted. A market with no settled value (an empty `result`
 * or `expirationValue`) is skipped, and doesn't count its event. A value that is present but doesn't parse is off the grid.
 * A failed read fails the check, and so does a read that left out records it couldn't read (`skipped`), which could hide a
 * value off the grid ("unreadable" is never "absent").
 */
export function checkPastResults(past: PastResults, resolution: ExactDecimal): PastResultsCheck {
  if (past.live.kind !== 'read' || past.historical.kind === 'failed') return { ok: false, why: 'read-failed' };
  // `!== 0`, not `> 0`: a count that isn't a number fails the check too.
  const historicalSkipped = past.historical.kind === 'read' ? past.historical.skipped : 0;
  if (past.live.skipped !== 0 || historicalSkipped !== 0) return { ok: false, why: 'unreadable-records', skipped: past.live.skipped + historicalSkipped };
  const all = past.historical.kind === 'read' ? [...past.live.markets, ...past.historical.markets] : past.live.markets;
  const seen = new Set<string>();
  const events = new Set<string>();
  for (const m of all) {
    // The grid is checked on every copy of a market, so a later copy that differs can't hide behind the first; only the event count skips a repeat.
    const first = !seen.has(m.ticker);
    seen.add(m.ticker);
    if (isEmpty(m.result) || isEmpty(m.expirationValue)) continue;
    const value = m.expirationValue as string;
    const v = parseExactDecimal(value);
    if (v === null) return { ok: false, why: 'off-grid', ticker: m.ticker, value };
    const scale = Math.max(v.scale, resolution.scale);
    if (atScale(v, scale) % atScale(resolution, scale) !== 0n) return { ok: false, why: 'off-grid', ticker: m.ticker, value };
    if (first) events.add(m.eventTicker);
  }
  // The 10 distinct events.
  return events.size >= PAST_RESULTS_EVENTS ? { ok: true, events: events.size } : { ok: false, why: 'too-few-events', events: events.size };
}

// ---- The proof --------------------------------------------------------------------------------------------------------

/** One market of the fresh event read (`EventMarket`), its strikes with the hub's merged live strikes on top. */
export interface ProofMarket extends StrikeFields {
  /**
   * `is_provisional` as the fresh event read gives it: the parser has made absent or null `false` (Kalshi omits the field
   * when false) and any value that isn't a boolean `'unreadable'`. Required, so a catalog `Market`, which has none, can't
   * stand in for a fresh-read market. Anything but `false` is provisional.
   */
  isProvisional: IsProvisional;
}

/** The fresh `GET /events/{ticker}` read (`eventWithMarkets`): the proof's market list, `skipped` and `isProvisional` come from it only. */
export interface ProofEventRead {
  event: { mutuallyExclusive: boolean; seriesTicker: string };
  markets: readonly ProofMarket[];
  /** Markets left out of the read as unreadable; 0 means the list is whole. */
  skipped: number;
}

export interface ProofInput {
  /** The core's clock, Unix seconds. */
  now: number;
  /** The event view's latest successful fresh event read in this run; null with catalog rows alone. Its `readAt` is the event row's. */
  eventRead: Read<ProofEventRead> | null;
  /** The event's series row, its `readAt` the later of its catalog `synced_at` and the fresh read; null when unknown. */
  series: Read<{ ticker: string }> | null;
  /** Each market's $1-test result by ticker (payout.ts), on the same merged strikes. A market with none fails. */
  payouts: ReadonlyMap<string, PayoutResult>;
  /** The resolutions file, read (resolutions.ts). An invalid file gives no series a resolution. */
  resolutions: Resolutions;
  /** The series' past results; null when they haven't been read. */
  pastResults: PastResults | null;
  /** Every ticker a `created` message has named for this event. Each must be in the read's market list. */
  createdTickers: readonly string[];
  /** A session change (a reconnect or a wake) since the fresh event read: it voids the proof until the next read. */
  sessionChanged: boolean;
}

const notProven = (reason: NotProvenReason, extra: { grid?: GridFault; tickers?: string[]; pastResults?: PastResultsFault } = {}): ProofResult => ({
  kind: 'not-proven',
  reason,
  ...extra,
});

/** Why the past results don't pass for this series, or null when they do: not read, read for another series, or `checkPastResults` failing. */
function pastResultsFault(past: PastResults | null, resolution: ExactDecimal, seriesTicker: string): PastResultsFault | null {
  if (past === null) return { reason: 'read-failed' };
  if (past.seriesTicker !== seriesTicker) return { reason: 'other-series', value: String(past.seriesTicker) };
  const r = checkPastResults(past, resolution);
  if (r.ok) return null;
  return r.why === 'off-grid' ? { reason: 'off-grid', ticker: r.ticker, value: r.value } : { reason: r.why };
}

/**
 * Whether the event covers every outcome. Each condition is checked in the order listed here, and the first that fails is the
 * result:
 * no fresh event read; not mutually exclusive; event or series unknown (missing, another series, or older than an hour);
 * skipped markets; a market not paying $1; a market with no numeric bounds; a missing tail; no resolution; the grid rule;
 * the past results; a created ticker the read doesn't list; a session change since the read; a provisional market.
 */
export function proveCoverage(input: ProofInput): ProofResult {
  const { now, series } = input;
  const read = input.eventRead;
  if (read === null) return notProven('no-fresh-event-read');
  const { event, markets, skipped } = read.value;
  if (event.mutuallyExclusive !== true) return notProven('not-mutually-exclusive');
  if (series === null || series.value.ticker !== event.seriesTicker || isOld(read.readAt, now) || isOld(series.readAt, now)) return notProven('event-or-series-unknown');
  if (skipped !== 0) return notProven('skipped-markets');

  const notOneDollar = markets.filter((m) => input.payouts.get(m.ticker)?.kind !== 'pays-one-dollar').map((m) => m.ticker);
  if (notOneDollar.length > 0) return notProven('market-not-one-dollar', { tickers: notOneDollar });
  const bounds = markets.map(marketBounds);
  const noBounds = markets.filter((_, i) => bounds[i] === null).map((m) => m.ticker);
  if (noBounds.length > 0) return notProven('no-numeric-bounds', { tickers: noBounds });
  const ranges = bounds as MarketBounds[];
  if (!ranges.some((b) => b.lower === null) || !ranges.some((b) => b.upper === null)) return notProven('no-tail');

  const entry = resolutionFor(input.resolutions, event.seriesTicker);
  if (entry === null || entry.resolution.units <= 0n) return notProven('no-resolution');
  const grid = checkGrid(ranges, entry.resolution);
  if (grid.fault !== null) return notProven('grid', grid.tickers.length > 0 ? { grid: grid.fault, tickers: grid.tickers } : { grid: grid.fault });

  const past = pastResultsFault(input.pastResults, entry.resolution, event.seriesTicker);
  if (past !== null) return notProven('past-results', { pastResults: past });

  const listed = new Set(markets.map((m) => m.ticker));
  const missing = [...new Set(input.createdTickers)].filter((t) => !listed.has(t));
  if (missing.length > 0) return notProven('created-not-listed', { tickers: missing });
  if (input.sessionChanged) return notProven('session-changed');

  const provisional = markets.filter((m) => m.isProvisional !== false).map((m) => m.ticker);
  if (provisional.length > 0) return notProven('provisional', { tickers: provisional });
  const keys = markets.map((m) => ({ ticker: m.ticker, strikeType: m.strikeType, floorStrike: m.floorStrike, capStrike: m.capStrike }));
  return { kind: 'proven', checked: markets.map((m) => m.ticker), readAt: read.readAt, keys };
}
