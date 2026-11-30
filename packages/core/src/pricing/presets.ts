/**
 * The preset cards' arithmetic on an event's outcome line. Pure: the line, the market's
 * probabilities and the settings all come in.
 *
 * A preset is a target set of outcomes along the line, given as a run of outcome indexes, or every outcome but a run.
 * A build is a set of legs, all of one size, that pays $1 per contract more on the target outcomes than on the rest; its floor is
 * what it pays on every outcome (0 for YES on the target, more for NO on the rest). `candidateBuilds` proposes the builds of a target and
 * `buildFloor` checks each one's shape on every outcome, so a build that doesn't pay the target's shape is never offered.
 *
 * Units: money in $0.000001 units (one 0.01 contract that wins pays 10_000); quantities in 0.01-contract units.
 */
import type { PayoffPresetKind } from '@improvedbroccoli/protocol';
import { outcomePayoffs, type PayoffLeg } from './payoff';
import type { Outcome } from './threshold';

export type PresetKind = PayoffPresetKind;

/** A target on a line of outcomes: the run `from`..`to` (inclusive, 0 the lowest outcome), or every outcome but that run when `invert`. */
export interface PresetTarget {
  from: number;
  to: number;
  invert: boolean;
}

/** What one 0.01 contract pays when it wins, in money units (payoff.ts). */
const PAYS_PER_UNIT = 10_000;
/** Slack on "reaches one half", so a sum of decimal probabilities that should be exactly 1/2 isn't missed by float rounding. */
const HALF_SLACK = 1e-9;

/** The probabilities, when there is one finite number per outcome of the line; else null. */
function usable(market: readonly number[] | null, n: number): readonly number[] | null {
  if (market === null || market.length !== n || !market.every((p) => Number.isFinite(p))) return null;
  return market;
}

/** The lowest edge k in 1..n − 1 at which the probability below it (outcomes 0..k − 1) reaches one half; n − 1 if it never does. */
function medianEdge(market: readonly number[] | null, n: number): number {
  const p = usable(market, n);
  if (p === null) return Math.max(1, Math.floor(n / 2));
  let below = 0;
  for (let k = 1; k < n; k++) {
    below += p[k - 1] ?? 0;
    if (below >= 0.5 - HALF_SLACK) return k;
  }
  return n - 1;
}

/** The most likely outcome (the lowest index on a tie), or the line's middle without usable probabilities. */
function likeliest(market: readonly number[] | null, n: number): number {
  const p = usable(market, n);
  if (p === null) return Math.floor(n / 2);
  let best = 0;
  for (let i = 1; i < n; i++) if ((p[i] ?? 0) > (p[best] ?? 0)) best = i;
  return best;
}

function isIndex(v: number, n: number): boolean {
  return Number.isInteger(v) && v >= 0 && v < n;
}

/**
 * The target a card's settings make on a line of `n` outcomes (`PayoffPresetSpec` in the protocol says what each kind uses):
 * - the end a kind ignores is filled in ('above': `to` = n − 1; 'below': `from` = 0; 'not': `to` = `from`), and whatever was given for it is not looked at;
 * - a null end the kind uses gets its default from the market's probabilities: a level at the median edge (the lowest
 *   outcome index at which the probability below it reaches one half), a range on the most likely outcome and one on each side (cut
 *   at the line's ends), "not this outcome" on the most likely outcome; without probabilities (null, or not one finite number per
 *   outcome), the line's middle. A default is always valid for its kind ('above' never starts at 0, 'below' never ends on the last
 *   outcome), and for a range with one end given, the other end's default is held on the right side of it, so a default never makes
 *   `from` > `to`, and a default range that would be the whole line (on two or three outcomes) loses its default end instead (the
 *   upper one first);
 * - the target is checked: whole indexes inside the line, `from` ≤ `to`, and neither no outcome nor every outcome ('above' needs
 *   `from` ≥ 1, 'below' needs `to` ≤ n − 2, a range must leave at least one outcome out, and the line needs at least two outcomes).
 * Null when the settings can't make a target (the card then says 'input-invalid').
 */
export function resolveTarget(kind: PayoffPresetKind, from: number | null, to: number | null, n: number, market: readonly number[] | null): PresetTarget | null {
  if (!Number.isInteger(n) || n < 2) return null;
  switch (kind) {
    case 'above': {
      const f = from ?? medianEdge(market, n);
      return Number.isInteger(f) && f >= 1 && f <= n - 1 ? { from: f, to: n - 1, invert: false } : null;
    }
    case 'below': {
      const t = to ?? medianEdge(market, n) - 1;
      return Number.isInteger(t) && t >= 0 && t <= n - 2 ? { from: 0, to: t, invert: false } : null;
    }
    case 'not': {
      const f = from ?? likeliest(market, n);
      return isIndex(f, n) ? { from: f, to: f, invert: true } : null;
    }
    case 'inside':
    case 'outside': {
      const m = likeliest(market, n);
      let f = from ?? Math.max(0, m - 1);
      let t = to ?? Math.min(n - 1, m + 1);
      if (from === null && to !== null) f = Math.min(f, t);
      if (to === null && from !== null) t = Math.max(t, f);
      // On a short line the default range could be the whole line: give up the default end instead (the upper one first).
      if (f === 0 && t === n - 1) {
        if (to === null) t = n - 2;
        else if (from === null) f = 1;
      }
      if (!isIndex(f, n) || !isIndex(t, n) || f > t || (f === 0 && t === n - 1)) return null;
      return { from: f, to: t, invert: kind === 'outside' };
    }
  }
}

/** Whether each of the `n` outcomes is in the target. */
export function inTarget(target: PresetTarget, n: number): boolean[] {
  return Array.from({ length: n }, (_, i) => (i >= target.from && i <= target.to) !== target.invert);
}

/**
 * The candidate builds of a target on a line of `lineKind`, each a list of legs of `quantity`, YES builds first, then NO builds, then ones that
 * mix. Never an empty build, never the same legs twice. On a bracket event, YES on every market that resolves YES only inside the
 * target when those markets together hold exactly the target; then NO on every market that resolves YES only outside it when those
 * together hold every outcome outside it. On a threshold ladder, the markets at the target's edges: one market where the target
 * reaches an end of the line (YES on one whose YES outcomes are the target, or NO on one whose YES outcomes are the rest), else YES
 * on one market and NO on another. The markets come from the outcomes' `yes` lists, both "above" and "below" markets included. A
 * bracket event's candidates are only candidates, `buildFloor` checks each; a ladder's are picked by that same check. `quantity` is a whole
 * number of at least 1 (the protocol's check), and `outcomes` is never changed once made: its markets are worked out once and kept with it.
 */
export function candidateBuilds(lineKind: 'bracket' | 'threshold', outcomes: readonly Outcome[], target: readonly boolean[], quantity: number): PayoffLeg[][] {
  // A target of no outcome or of every outcome has no build.
  if (target.length !== outcomes.length || !target.some((t) => t) || target.every((t) => t)) return [];
  const { markets, every, varying, byWins } = lineIndexOf(outcomes);
  const inside = target.reduce((bits, t, i) => (t === true ? bits | (1n << BigInt(i)) : bits), 0n);
  const outside = every ^ inside;
  const yes = (ticker: string): PayoffLeg => ({ ticker, side: 'yes', quantity });
  const no = (ticker: string): PayoffLeg => ({ ticker, side: 'no', quantity });
  const builds: PayoffLeg[][] = [];
  const seen = new Set<string>();
  const add = (legs: PayoffLeg[]): void => {
    if (legs.length === 0) return;
    const key = legs.map((l) => `${l.side}:${l.ticker}`).sort().join('|');
    if (seen.has(key)) return;
    seen.add(key);
    builds.push(legs);
  };
  const held = (ms: readonly LineMarket[]): bigint => ms.reduce((bits, m) => bits | m.wins, 0n);

  if (lineKind === 'bracket') {
    // YES on the markets that resolve YES only inside the target, when they hold all of it; NO on those only outside it, likewise.
    const inOnly = markets.filter((m) => (m.wins & outside) === 0n);
    if ((held(inOnly) & inside) === inside) add(inOnly.map((m) => yes(m.ticker)));
    const outOnly = markets.filter((m) => (m.wins & inside) === 0n);
    if ((held(outOnly) & outside) === outside) add(outOnly.map((m) => no(m.ticker)));
    return builds;
  }

  // The shape `buildFloor` checks, for builds of one or two legs, off each market's wins. A leg pays one size (`quantity` × $1, more
  // than 0 by the protocol's check) where it wins: YES where its market resolves YES, NO where it doesn't. One leg has the shape when it
  // pays 0 off the target and one size on it: YES on a market whose wins are the target, NO on one whose wins are the rest. YES on a
  // with NO on b pays one size for a winning and one for b losing, so the pair has the shape when a's wins less b's are one number on
  // every outcome off the target and that number plus one on it: b's wins are a's with the target cleared (a winning on all of it), or
  // a's with everything off the target set (a winning on none of that). Only a market whose wins are the target meets both, and its
  // partners would win everywhere or nowhere, which no market in `varying` does; and a is never its own partner, as the target and the
  // rest each hold an outcome. So each a has one set of wins to look up, and every market with them is a partner, in market order: the
  // order a scan of every pair found them. That scan was cubic in the markets and held the core for seconds on a ladder of 188 markets
  // (2026-11-26).
  for (const m of markets) if (m.wins === inside) add([yes(m.ticker)]);
  for (const m of markets) if (m.wins === outside) add([no(m.ticker)]);
  for (const a of varying) {
    const partner = (a.wins & inside) === inside ? a.wins & outside : (a.wins & outside) === 0n ? a.wins | outside : null;
    for (const j of partner === null ? [] : (byWins.get(partner) ?? [])) add([yes(a.ticker), no(varying[j]!.ticker)]);
  }
  return builds;
}

/** A market of a line, with the outcomes where it resolves YES as bits (outcome i is bit i). */
interface LineMarket {
  ticker: string;
  wins: bigint;
}

/** A line's markets, worked out once for the line. */
interface LineIndex {
  /** Each market of the line, in the order it first appears in the outcomes' `yes` lists. */
  markets: LineMarket[];
  /** Every outcome of the line. */
  every: bigint;
  /** The markets that resolve YES on some outcomes and not on others: one that resolves YES on every outcome or on none adds nothing to a pair. */
  varying: LineMarket[];
  /**
   * The places in `varying` of the markets with each set of wins, in order. Keyed by the bits themselves: a long key is hashed by its
   * low bits, so the wins of a long ladder's upper markets share a bucket, which costs milliseconds at Kalshi's ladder sizes (300 markets)
   * and would want a string key on a line of thousands.
   */
  byWins: Map<bigint, number[]>;
}

// The index of each line asked about, kept while the line is: the cards and their narrowing ask one line for hundreds of targets at each
// tick on a long ladder. A line is never changed once made.
const lineIndexes = new WeakMap<readonly Outcome[], LineIndex>();

function lineIndexOf(outcomes: readonly Outcome[]): LineIndex {
  const kept = lineIndexes.get(outcomes);
  if (kept !== undefined) return kept;
  const wins = new Map<string, bigint>();
  outcomes.forEach((o, i) => {
    for (const ticker of o.yes) wins.set(ticker, (wins.get(ticker) ?? 0n) | (1n << BigInt(i)));
  });
  const markets = [...wins.entries()].map(([ticker, w]) => ({ ticker, wins: w }));
  const every = (1n << BigInt(outcomes.length)) - 1n;
  const varying = markets.filter((m) => m.wins !== 0n && m.wins !== every);
  const byWins = new Map<bigint, number[]>();
  varying.forEach((m, j) => {
    const places = byWins.get(m.wins);
    if (places === undefined) byWins.set(m.wins, [j]);
    else places.push(j);
  });
  const index = { markets, every, varying, byWins };
  lineIndexes.set(outcomes, index);
  return index;
}

/**
 * The shape check: the build's floor, what its legs pay on every outcome (money units), when they pay exactly that on
 * each outcome outside the target and that plus `quantity` × $1 on each outcome in it; else null. Null too for no legs, a target
 * that doesn't match the line, and a target of no outcome or of every outcome.
 */
export function buildFloor(outcomes: readonly Outcome[], legs: readonly PayoffLeg[], target: readonly boolean[], quantity: number): number | null {
  if (legs.length === 0 || target.length !== outcomes.length) return null;
  const payoffs = outcomePayoffs(outcomes, legs, 0);
  let floor: number | null = null;
  for (let i = 0; i < payoffs.length; i++) {
    if (target[i] === true) continue;
    const payout = payoffs[i]?.payout ?? NaN;
    if (floor === null) floor = payout;
    else if (payout !== floor) return null;
  }
  if (floor === null) return null;
  let inside = 0;
  for (let i = 0; i < payoffs.length; i++) {
    if (target[i] !== true) continue;
    inside += 1;
    if (payoffs[i]?.payout !== floor + quantity * PAYS_PER_UNIT) return null;
  }
  return inside === 0 ? null : floor;
}

/**
 * The narrowing of a run `from`..`to`: the runs left as one outcome at a time is dropped from its less likely end (by
 * the market's probability; the upper end on a tie, or when either end's probability isn't a number), down to one outcome. The run
 * itself isn't included, so a run of one outcome gives none.
 */
export function narrowRuns(from: number, to: number, market: readonly number[] | null): { from: number; to: number }[] {
  const runs: { from: number; to: number }[] = [];
  let lo = from;
  let hi = to;
  while (lo < hi) {
    const a = market?.[lo];
    const b = market?.[hi];
    if (a !== undefined && b !== undefined && Number.isFinite(a) && Number.isFinite(b) && a < b) lo += 1;
    else hi -= 1;
    runs.push({ from: lo, to: hi });
  }
  return runs;
}
