/**
 * Expected value after fees, the arbitrage flag and fractional Kelly.
 *
 * These are the fee-based numbers: each needs the market to pay $1, its event's fee to be known and its price to be
 * usable (an active market with a live book that isn't crossed). Expected value against fair probabilities needs the fair
 * numbers' conditions too; those come in with the probability, withheld or not, from the fair probabilities.
 *
 * Buying YES takes the YES asks; buying NO takes the NO asks, 10000 − each YES bid in the same sizes. A purchase walks the book
 * best price first with one fee bound for the whole order (fees.ts), so every cost is an upper bound and the numbers here are
 * lower bounds on what an order is worth.
 *
 * Costs, sums, the arbitrage comparison, and Kelly's quantity, cost and caps are exact integers. Expected value, its share of
 * the cost and the Kelly fraction are floats, made from exact values only at that point. Pure: everything is passed in.
 */
import { holdsAny } from '../kalshi/parse';
import type { ExactDecimal } from '../kalshi/decimal';
import type { Positions } from '../kalshi/types';
import type { Level } from '../live/order-book';
import { purchaseCost, type Fee, type PurchaseCost } from './fees';
import { payoutWithheld, proofCovers, type PayoutResult, type ProofKey, type ProofResult, type Valued, type WithheldReason } from './types';

/** $1 in price units, and what one 0.01 contract pays in money units. */
const DOLLAR = 10_000;

export type Side = 'yes' | 'no';

/** One market's book, in YES terms, as the event view holds it. */
export interface Book {
  /** Received, and not stale, resyncing or unavailable. */
  live: boolean;
  /** YES bids, any order. */
  bids: readonly Level[];
  /** YES asks, any order. */
  asks: readonly Level[];
}

/** What the fee-based numbers need of a market. */
export interface MarketState {
  /** The $1 test's result (payout.ts). */
  payout: PayoutResult;
  /** Kalshi's status; only `active` feeds value numbers. */
  status: string;
  book: Book;
}

const value = <T>(v: T): { kind: 'value'; value: T } => ({ kind: 'value', value: v });
const withheld = <R extends string>(reason: R): { kind: 'withheld'; reason: R } => ({ kind: 'withheld', reason });

const total = (levels: readonly Level[]): number => levels.reduce((sum, l) => sum + l.qty, 0);

function checkQuantity(q: number, what: string): void {
  if (!Number.isSafeInteger(q) || q <= 0) throw new RangeError(`${what} ${q} is not a positive count of 0.01 contracts`);
}

/**
 * Whether a value the owner typed can be used: a whole, non-negative amount. An unusable one gives "withheld, invalid
 * input" instead of an error: one corrupt entry shouldn't take down the view. RangeErrors are for programming errors, and carry
 * no money figure.
 */
const isAmount = (v: number): boolean => Number.isSafeInteger(v) && v >= 0;

const isProbability = (p: number): boolean => Number.isFinite(p) && p >= 0 && p <= 1;

/**
 * The most a stake or a spend cap counts for in the search for a quantity: 2^50 money units (about $1.1 billion). It keeps every
 * cost the search computes within a safe integer, whatever the bankroll.
 */
const LIMIT_CEILING = 2 ** 50;

/**
 * Whether a market's prices can be used: `active`, with a live book that isn't crossed (best bid above
 * best ask). A level priced outside (0, $1) or with a count that isn't positive can't be priced either.
 */
export function priceUsable(market: MarketState): boolean {
  const { book } = market;
  if (market.status !== 'active' || !book.live) return false;
  for (const l of [...book.bids, ...book.asks]) {
    if (!Number.isSafeInteger(l.price) || l.price <= 0 || l.price >= DOLLAR) return false;
    if (!Number.isSafeInteger(l.qty) || l.qty <= 0) return false;
  }
  if (book.bids.length === 0 || book.asks.length === 0) return true;
  const bestBid = Math.max(...book.bids.map((l) => l.price));
  const bestAsk = Math.min(...book.asks.map((l) => l.price));
  return bestBid <= bestAsk;
}

/** The levels a side buys from, best first: YES at the YES asks, NO at 10000 − each YES bid, in the same sizes. */
export function sideAsks(book: Book, side: Side): Level[] {
  const levels = side === 'yes' ? book.asks.map((l) => ({ price: l.price, qty: l.qty })) : book.bids.map((l) => ({ price: DOLLAR - l.price, qty: l.qty }));
  return levels.sort((a, b) => a.price - b.price);
}

/** The levels a side sells into, best first: YES at the YES bids, NO at 10000 − each YES ask, in the same sizes, highest price first. */
export function sideBids(book: Book, side: Side): Level[] {
  const levels = side === 'yes' ? book.bids.map((l) => ({ price: l.price, qty: l.qty })) : book.asks.map((l) => ({ price: DOLLAR - l.price, qty: l.qty }));
  return levels.sort((a, b) => b.price - a.price);
}

type Gate = { ok: true; pi: number; fee: Fee } | { ok: false; reason: WithheldReason };

/** The gates a market's expected value and Kelly share, in order: the $1 test, the probability, the fee, the price. */
function gate(market: MarketState, probability: Valued<number>, fee: Valued<Fee>): Gate {
  const payout = payoutWithheld([market.payout]);
  if (payout !== null) return { ok: false, reason: payout };
  if (probability.kind === 'withheld') return { ok: false, reason: probability.reason };
  if (!isProbability(probability.value)) return { ok: false, reason: 'input-invalid' };
  if (fee.kind === 'withheld') return { ok: false, reason: fee.reason };
  if (!priceUsable(market)) return { ok: false, reason: 'price-unusable' };
  return { ok: true, pi: probability.value, fee: fee.value };
}

// ---- Expected value ---------------------------------------------------------------------------------------

export interface ExpectedValueInput {
  side: Side;
  /**
   * π, the probability that this side wins: for YES the market's p, for NO 1 − p (the worst-case method gives NO its own), from
   * the fair probabilities or the owner's. A withheld fair probability withholds the expected value, with its reason.
   */
  probability: Valued<number>;
  market: MarketState;
  /** The event's fee (fees.ts `resolveFee`). */
  fee: Valued<Fee>;
  /** The reference size, 0.01 contracts (default 100, one contract). */
  quantity: number;
  /** The fee bound's grid step, money units. */
  grid: number;
}

export interface ExpectedValue {
  side: Side;
  /** The size priced, 0.01 contracts. */
  quantity: number;
  /** Money units: the contracts before fees, the fee bound, and K, their sum. */
  price: number;
  feeBound: number;
  cost: number;
  /** π − K / (q × 10⁴): dollars per contract, a lower bound. */
  perContract: number;
  /** π × q × 10000 / K − 1: the expected value as a share of the cost (0.0541 is shown as 5.41%), a lower bound. */
  shareOfCost: number;
}

/**
 * Expected value after taker fees for buying one side now at the reference size. No ask (an empty side, or too little size for
 * the quantity) means none: "not enough size".
 */
export function expectedValue(input: ExpectedValueInput): Valued<ExpectedValue> {
  checkQuantity(input.quantity, 'reference size');
  const g = gate(input.market, input.probability, input.fee);
  if (!g.ok) return withheld(g.reason);
  const bought = purchaseCost(sideAsks(input.market.book, input.side), input.quantity, g.fee.multiplier, input.grid);
  if (bought === null) return withheld('not-enough-size');
  const { quantity } = input;
  return value({
    side: input.side,
    quantity,
    price: bought.price,
    feeBound: bought.feeBound,
    cost: bought.cost,
    perContract: g.pi - bought.cost / (quantity * DOLLAR),
    shareOfCost: (g.pi * quantity * DOLLAR) / bought.cost - 1,
  });
}

// ---- The arbitrage flag -----------------------------------------------------------------------------------

export interface ArbitrageSide {
  /** Σ Kᵢ: buying the quantity of this side in every market, money units. */
  cost: number;
  /** What the set pays: q × 10000 on the YES side (exactly one market resolves YES), q × 10000 × (n − 1) on the NO side. */
  payout: number;
  /** payout − cost: the profit when flagged, otherwise at most 0. */
  profit: number;
  /** cost < payout, strictly. */
  flagged: boolean;
}

/**
 * One side of the flag from the markets' costs Kᵢ (money units, one per market), exact. Refused (a RangeError: it is internal):
 * fewer than 2 costs, or a cost that isn't a non-negative integer.
 */
export function arbitrageSide(side: Side, costs: readonly number[], quantity: number): ArbitrageSide {
  checkQuantity(quantity, 'reference size');
  if (costs.length < 2) throw new RangeError('arbitrage: fewer than 2 costs');
  if (!costs.every(isAmount)) throw new RangeError('arbitrage: a cost is not a non-negative integer');
  const cost = costs.reduce((sum, k) => sum + k, 0);
  const payout = quantity * DOLLAR * (side === 'yes' ? 1 : costs.length - 1);
  if (!Number.isSafeInteger(cost) || !Number.isSafeInteger(payout)) throw new RangeError('arbitrage: beyond a safe integer');
  return { cost, payout, profit: payout - cost, flagged: cost < payout };
}

export interface ArbitrageInput {
  /** The event's coverage proof: the flag is only for a proven event, and for the markets the proof checked, strikes included. */
  proof: ProofResult;
  /** Every market of the event, with the ticker and strike fields the proof records. */
  markets: ReadonlyArray<MarketState & ProofKey>;
  fee: Valued<Fee>;
  /** The reference size, 0.01 contracts. */
  quantity: number;
  grid: number;
}

/** Each side, or why it isn't flagged: a side with any empty ask, or too little size for the quantity, is "not enough size". */
export interface Arbitrage {
  yes: Valued<ArbitrageSide>;
  no: Valued<ArbitrageSide>;
}

/** The arbitrage flag, both sides, after fees, at the reference size. */
export function arbitrage(input: ArbitrageInput): Valued<Arbitrage> {
  checkQuantity(input.quantity, 'reference size');
  const { proof, markets } = input;
  if (proof.kind === 'not-proven' && proof.reason === 'skipped-markets') return withheld('skipped-markets');
  if (markets.length === 0 || !proofCovers(proof, markets)) return withheld('not-proven');
  const payout = payoutWithheld(markets.map((m) => m.payout));
  if (payout !== null) return withheld(payout);
  if (input.fee.kind === 'withheld') return withheld(input.fee.reason);
  if (!markets.every(priceUsable)) return withheld('price-unusable');
  const fee = input.fee.value;
  const flag = (side: Side): Valued<ArbitrageSide> => {
    const costs: number[] = [];
    for (const m of markets) {
      const bought = purchaseCost(sideAsks(m.book, side), input.quantity, fee.multiplier, input.grid);
      if (bought === null) return withheld('not-enough-size');
      costs.push(bought.cost);
    }
    return value(arbitrageSide(side, costs, input.quantity));
  };
  return value({ yes: flag('yes'), no: flag('no') });
}

// ---- Fractional Kelly -------------------------------------------------------------------------------------

/** The latest positions read for the event: read (with `holdsAny`), failed, or still in flight ("not yet known"). */
export type PositionsState = { kind: 'read'; holdsAny: boolean } | { kind: 'failed' } | { kind: 'in-flight' };

/** A positions read that succeeded. A fully exited position (0) isn't held. */
export function positionsRead(positions: Positions): PositionsState {
  return { kind: 'read', holdsAny: holdsAny(positions) };
}

/** The safety layer's per-order caps, each optional. */
export interface KellyCaps {
  /** 0.01 contracts. */
  size?: number;
  /** Money units. */
  spend?: number;
}

export interface KellyInput {
  side: Side;
  /** π, as for expected value: fair (needing a proven event) or the owner's. */
  probability: Valued<number>;
  market: MarketState;
  fee: Valued<Fee>;
  /** The reference size, 0.01 contracts: c is the cost per contract there. */
  referenceQuantity: number;
  grid: number;
  /** The event's latest positions read. */
  positions: PositionsState;
  /** The owner's typed bankroll, money units, or null. It always wins. */
  typedBankroll: number | null;
  /** `Balance.portfolioValue` (cash plus positions), or null when the balance couldn't be read. */
  portfolioValue: number | null;
  /** λ, the Kelly fraction: at least 0, at most 1 (default 0.25). */
  fraction: number;
  caps?: KellyCaps;
}

export interface KellySize {
  side: Side;
  /** q_c, 0.01 contracts: the reference size, or the book's whole depth when the book is thinner. */
  referenceQuantity: number;
  /** c = K(q_c) / (q_c × 10⁴), dollars per contract. */
  referenceCost: number;
  /** f = (π − c) / (1 − c). */
  fullKelly: number;
  /** λ × f. */
  usedFraction: number;
  /** The bankroll used, money units: the typed one, or the portfolio value. */
  bankroll: number;
  /** ⌊λ × f × bankroll⌋, money units. */
  stake: number;
  /** The size shown, 0.01 contracts, after the caps. 0 means no size (the caps left none worth buying). */
  quantity: number;
  /** Money units, for the size shown: the contracts before fees, the fee bound, and the cost K(q). */
  price: number;
  feeBound: number;
  cost: number;
  /** π × q × 10000 − K(q), money units (a float): at least 0. */
  expectedValue: number;
  /** The levels Kelly may walk ran out before the stake or the expected value's peak did. */
  cappedByBook: boolean;
  /** A cap set the size, below the quantity Kelly found. A size that equals a cap exactly isn't cut. */
  cutBySizeCap: boolean;
  cutBySpendCap: boolean;
}

/** A Kelly size, or why none shows. `holds-position` (the owner holds something in the event): Kelly is only for an event they hold nothing in. */
export type KellyResult = Valued<KellySize>;

/**
 * q*: the end of the last level whose contracts each add expected value (π minus the ask, the exact fee and the fill bound,
 * above 0), or the end of the levels. Walked best first, stopping at the first level that adds none: with the formula's factor
 * a contract's cost rises with its price, so no later level adds any either.
 */
function peakQuantity(levels: readonly Level[], pi: number, m: ExactDecimal): number {
  const fill = m.units === 0n ? 0 : 1; // A multiplier of 0 has no fee bound at all, the fills term included.
  const scale = 10 ** (m.scale + 6);
  let q = 0;
  for (const l of levels) {
    const fee = Number(m.units * 7n * BigInt(l.price) * BigInt(DOLLAR - l.price)) / scale; // money units per 0.01 contract
    if (!(pi * DOLLAR - l.price - fee - fill > 0)) break;
    q += l.qty;
  }
  return q;
}

/** The most quantity the levels (best first) give for `limit` money units before any fee: the contracts' price alone. */
function quantityWithin(levels: readonly Level[], limit: number): number {
  let q = 0;
  let left = limit;
  for (const l of levels) {
    const n = Math.min(l.qty, Math.floor(left / l.price));
    q += n;
    left -= n * l.price;
    if (n < l.qty) break;
  }
  return q;
}

/** A fractional-Kelly size for buying one side, or why none shows. */
export function kelly(input: KellyInput): KellyResult {
  const { side, market, referenceQuantity, grid, fraction } = input;
  checkQuantity(referenceQuantity, 'reference size');
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new RangeError(`Kelly fraction ${fraction} is not between 0 and 1`);
  const caps = input.caps ?? {};
  if ((caps.size !== undefined && !isAmount(caps.size)) || (caps.spend !== undefined && !isAmount(caps.spend))) return withheld('input-invalid');

  const g = gate(market, input.probability, input.fee);
  if (!g.ok) return withheld(g.reason);
  const { pi } = g;
  const m = g.fee.multiplier;

  // c, at the reference size; a book thinner than that is priced at its whole depth.
  const asks = sideAsks(market.book, side);
  const depth = total(asks);
  if (depth === 0) return withheld('not-enough-size');
  const qc = Math.min(referenceQuantity, depth);
  const reference = purchaseCost(asks, qc, m, grid);
  if (reference === null) return withheld('not-enough-size');
  const c = reference.cost / (qc * DOLLAR);
  if (!(pi > c)) return withheld('no-edge');
  const f = (pi - c) / (1 - c); // above 0: c < π ≤ 1

  // The owner holds nothing in the event, by a read that succeeded.
  if (input.positions.kind !== 'read') return withheld('positions-not-yet-known');
  if (input.positions.holdsAny) return withheld('holds-position');

  // The typed bankroll always wins; otherwise the portfolio value.
  const bankroll = input.typedBankroll ?? input.portfolioValue;
  if (bankroll === null) return withheld('no-bankroll');
  if (!isAmount(bankroll)) return withheld('input-invalid');

  const usedFraction = fraction * f;
  const stake = Math.floor(usedFraction * bankroll);

  // The walk stops before any level whose ask is at or above π: none of it is bought, however large the stake.
  const allowed: Level[] = [];
  for (const l of asks) {
    if (l.price / DOLLAR >= pi) break;
    allowed.push(l);
  }
  const allowedDepth = total(allowed);
  const buy = (q: number): PurchaseCost => {
    const bought = purchaseCost(allowed, q, m, grid);
    if (bought === null) throw new Error('Kelly: walked past the allowed levels');
    return bought;
  };
  const costOf = (q: number): number => (q === 0 ? 0 : buy(q).cost);
  const evOf = (q: number): number => pi * q * DOLLAR - costOf(q);
  /**
   * The largest q in [0, hi] whose cost is at most `limit`. The cost grows with q, so a bisection finds it. The search's top is
   * first cut to what the limit can pay for in contracts alone (the cost is at least that), so a huge level is never priced whole.
   */
  const largestWithin = (rawLimit: number, rawHi: number): number => {
    const limit = Math.min(rawLimit, LIMIT_CEILING);
    const hi = Math.min(rawHi, quantityWithin(allowed, limit));
    if (hi === 0 || costOf(hi) <= limit) return hi;
    let lo = 0;
    let top = hi; // costOf(top) > limit
    while (top - lo > 1) {
      const mid = lo + Math.floor((top - lo) / 2);
      if (costOf(mid) <= limit) lo = mid;
      else top = mid;
    }
    return lo;
  };

  // The quantity: the smaller of the stake's quantity and the expected value's peak.
  const qK = largestWithin(stake, allowedDepth);
  let q = Math.min(qK, peakQuantity(allowed, pi, m));
  const bookLimited = q > 0 && q === allowedDepth;
  // Checked directly against the rules: within the stake, and an expected value of at least 0 at its own cost. Below 0, the
  // fixed grid step of the fee bound outweighs the edge at that size, and no quantity qualifies.
  if (q > 0 && (costOf(q) > stake || evOf(q) < 0)) q = 0;
  if (q === 0) return withheld('stake-below-smallest-order');

  // The caps: the least of the quantity, the size cap, and the largest quantity whose cost is within the spend cap.
  const bySize = caps.size === undefined ? q : Math.min(q, caps.size);
  const bySpend = caps.spend === undefined ? q : largestWithin(caps.spend, q);
  let shown = Math.min(bySize, bySpend);
  const cutBySizeCap = bySize < q && bySize === shown;
  const cutBySpendCap = bySpend < q && bySpend === shown;
  // The rule holds for the size shown: a cap that leaves a size with negative expected value leaves none.
  if (shown > 0 && evOf(shown) < 0) shown = 0;

  const bought = shown === 0 ? null : buy(shown);
  return value({
    side,
    referenceQuantity: qc,
    referenceCost: c,
    fullKelly: f,
    usedFraction,
    bankroll,
    stake,
    quantity: shown,
    price: bought?.price ?? 0,
    feeBound: bought?.feeBound ?? 0,
    cost: bought?.cost ?? 0,
    expectedValue: bought === null ? 0 : pi * shown * DOLLAR - bought.cost,
    cappedByBook: bookLimited && shown === q,
    cutBySizeCap,
    cutBySpendCap,
  });
}
