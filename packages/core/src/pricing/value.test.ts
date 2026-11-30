import { describe, expect, it } from 'vitest';
import { PAYS } from './pricing-test-support';
import type { KalshiEvent, MarketPosition, Series } from '../kalshi/types';
import type { Level } from '../live/order-book';
import { CENT_GRID, purchaseCost, resolveFee, type Fee } from './fees';
import type { PayoutResult, ProofKey, ProofResult, Valued } from './types';
import {
  arbitrage,
  arbitrageSide,
  expectedValue,
  kelly,
  positionsRead,
  type KellyCaps,
  type KellyResult,
  type KellySize,
  type MarketState,
  type PositionsState,
  type Side,
} from './value';

// Every value is invented.

const ONE_FEE: Fee = { feeType: 'quadratic', multiplier: { units: 1n, scale: 0 }, source: 'series', scheduled: [] };
const FEE: Valued<Fee> = { kind: 'value', value: ONE_FEE };
const ZERO_FEE: Valued<Fee> = { kind: 'value', value: { ...ONE_FEE, multiplier: { units: 0n, scale: 0 } } };
/** A market's ticker and strike fields as the proof records them (the arbitrage flag's markets are named `KXSYNV-1`, `KXSYNV-2`...). */
const keyOf = (ticker: string): ProofKey => ({ ticker, strikeType: 'between', floorStrike: '10', capStrike: '20' });
/** A proof of exactly these markets. */
const provenFor = (tickers: string[]): ProofResult => ({ kind: 'proven', checked: tickers, keys: tickers.map(keyOf), readAt: 1_800_000_000 });
const tickersOf = (n: number): string[] => Array.from({ length: n }, (_, i) => `KXSYNV-${i + 1}`);
const known = (p: number): Valued<number> => ({ kind: 'value', value: p });

/** A level at a price in cents for a number of contracts, in this app's units. */
const lvl = (cents: number, contracts: number): Level => ({ price: Math.round(cents * 100), qty: Math.round(contracts * 100) });
/** A book deep enough never to run out. */
const DEEP = 1_000_000;

function market(asks: Level[], bids: Level[] = [], over: { status?: string; live?: boolean; payout?: PayoutResult } = {}): MarketState {
  return { payout: over.payout ?? PAYS, status: over.status ?? 'active', book: { live: over.live ?? true, bids, asks } };
}

/** Floats are compared within 10⁻⁶. */
const near = (actual: number, expected: number, tolerance = 1e-6) => expect(Math.abs(actual - expected)).toBeLessThan(tolerance);

// ---- Expected value -------------------------------------------------------------------------------------------------

function ev(o: { side?: Side; pi?: Valued<number>; market?: MarketState; fee?: Valued<Fee>; quantity?: number }) {
  return expectedValue({
    side: o.side ?? 'yes',
    probability: o.pi ?? known(0.45),
    market: o.market ?? market([lvl(40, DEEP)]),
    fee: o.fee ?? FEE,
    quantity: o.quantity ?? 100,
    grid: CENT_GRID,
  });
}

describe('expected value: the table', () => {
  it.each<[string, Side, MarketState, number, number, number, number, string]>([
    // buy, the market, size (0.01 contracts), π, cost (money units), expected value per contract, its share, the share shown
    ['YES at 40¢, 1 contract', 'yes', market([lvl(40, DEEP)]), 100, 0.45, 426_900, 0.0231, '5.41'],
    ['YES at 40¢, 100 contracts', 'yes', market([lvl(40, DEEP)]), 10000, 0.45, 41_700_000, 0.033, '7.91'],
    ['NO at 62¢ (YES bid 38¢), 1 contract', 'no', market([], [lvl(38, DEEP)]), 100, 0.55, 646_592, -0.096592, '-14.94'],
  ])('%s', (_label, side, m, quantity, pi, cost, perContract, shown) => {
    const r = ev({ side, market: m, quantity, pi: known(pi) });
    if (r.kind !== 'value') throw new Error(`withheld: ${r.reason}`);
    expect(r.value.cost).toBe(cost);
    expect(r.value.price + r.value.feeBound).toBe(cost);
    near(r.value.perContract, perContract);
    near(r.value.shareOfCost, (pi * quantity * 10_000) / cost - 1);
    expect((r.value.shareOfCost * 100).toFixed(2)).toBe(shown);
  });

  it('gives the rounded table values too: $0.0231 and 5.41% at one contract', () => {
    const r = ev({});
    expect(r.kind === 'value' && [r.value.perContract.toFixed(4), r.value.shareOfCost.toFixed(6)]).toEqual(['0.0231', '0.054111']);
  });
});

describe('expected value: gates', () => {
  it.each<[string, Parameters<typeof ev>[0], string]>([
    ['an empty ask', { market: market([], [lvl(38, DEEP)]) }, 'not-enough-size'],
    ['a book too thin for the size', { market: market([lvl(40, 0.5)]) }, 'not-enough-size'],
    ['a market that pays a fraction', { market: market([lvl(40, DEEP)], [], { payout: { kind: 'fraction', reason: 'notional' } }) }, 'not-one-dollar'],
    ['a market whose payout can’t be read', { market: market([lvl(40, DEEP)], [], { payout: { kind: 'unknown', fields: ['notional_value'] } }) }, 'payout-unknown'],
    ['an unknown fee', { fee: { kind: 'withheld', reason: 'fee-unknown' } }, 'fee-unknown'],
    ['a book that isn’t live', { market: market([lvl(40, DEEP)], [], { live: false }) }, 'price-unusable'],
    ['a paused market', { market: market([lvl(40, DEEP)], [], { status: 'paused' }) }, 'price-unusable'],
    ['a crossed book', { market: market([lvl(49, DEEP)], [lvl(50, DEEP)]) }, 'price-unusable'],
    ['a fair probability withheld', { pi: { kind: 'withheld', reason: 'not-proven' } }, 'not-proven'],
    ['an ask priced at $0', { market: market([{ price: 0, qty: 10000 }, lvl(40, DEEP)]) }, 'price-unusable'],
    ['an ask priced at $1', { market: market([lvl(40, DEEP), { price: 10000, qty: 10000 }]) }, 'price-unusable'],
    ['a bid priced at $0', { market: market([lvl(40, DEEP)], [{ price: 0, qty: 10000 }]) }, 'price-unusable'],
    ['a bid priced at $1', { market: market([lvl(40, DEEP)], [{ price: 10000, qty: 10000 }]) }, 'price-unusable'],
    ['an ask with no count', { market: market([{ price: 4000, qty: 0 }, lvl(41, DEEP)]) }, 'price-unusable'],
    ['a bid with no count', { market: market([lvl(40, DEEP)], [{ price: 3800, qty: 0 }]) }, 'price-unusable'],
  ])('none with %s', (_label, input, reason) => {
    expect(ev(input)).toEqual({ kind: 'withheld', reason });
  });

  it('withholds as invalid input a probability that is NaN or outside 0 to 1, and accepts the ends', () => {
    for (const p of [1.5, -0.1, Number.NaN, Infinity]) expect(ev({ pi: known(p) })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(ev({ pi: known(1) }).kind).toBe('value');
    expect(ev({ pi: known(0) }).kind).toBe('value');
  });

  it('still throws for a programming error: a reference size that isn’t a positive count', () => {
    expect(() => ev({ quantity: 0 })).toThrow(RangeError);
    expect(() => ev({ quantity: 1.5 })).toThrow(RangeError);
  });

  it('gives an expected value of exactly 0 as a value, not as no edge', () => {
    // At π equal to the whole cost per contract, K / (q × 10⁴), the expected value is 0.
    const r = ev({ pi: known(0.4269) });
    expect(r.kind === 'value' && r.value.perContract).toBe(0);
    expect(r.kind === 'value' && r.value.shareOfCost).toBe(0);
  });

  it('prices with a multiplier of 0: no fee at all, the fill bound and grid step included', () => {
    const r = ev({ fee: ZERO_FEE, market: market([lvl(35, 100), lvl(40, 100)]), quantity: 20000, pi: known(0.40005) });
    if (r.kind !== 'value') throw new Error(`withheld: ${r.reason}`);
    expect(r.value).toMatchObject({ price: 75_000_000, feeBound: 0, cost: 75_000_000 });
    near(r.value.perContract, 0.02505);
  });

  it('prices a locked book (bid equal to ask), which isn’t crossed', () => {
    expect(ev({ market: market([lvl(40, DEEP)], [lvl(40, DEEP)]) }).kind).toBe('value');
  });
});

// ---- The arbitrage flag -------------------------------------------------------------------------------------------

const asksAt = (...cents: number[]) => cents.map((c) => market([lvl(c, 1000)]));
const bidsAt = (...cents: number[]) => cents.map((c) => market([], [lvl(c, 1000)]));
const arb = (markets: MarketState[], quantity: number, proof?: ProofResult, fee: Valued<Fee> = FEE) => {
  const named = markets.map((m, i) => ({ ...m, ...keyOf(`KXSYNV-${i + 1}`) }));
  return arbitrage({ proof: proof ?? provenFor(tickersOf(markets.length)), markets: named, fee, quantity, grid: CENT_GRID });
};

describe('the arbitrage flag: the examples', () => {
  it.each<[string, MarketState[], Side, number, { cost: number; payout: number; flagged: boolean; profit?: number }]>([
    ['asks 30¢, 33¢, 30¢, one of each', asksAt(30, 33, 30), 'yes', 100, { cost: 1_005_177, payout: 1_000_000, flagged: false }],
    ['asks 30¢, 33¢, 30¢, 100 of each', asksAt(30, 33, 30), 'yes', 10000, { cost: 97_547_700, payout: 100_000_000, flagged: true, profit: 2_452_300 }],
    ['asks 32¢, 34¢, 32¢, one of each', asksAt(32, 34, 32), 'yes', 100, { cost: 1_056_472, payout: 1_000_000, flagged: false }],
    ['asks 32¢, 34¢, 32¢, 100 of each', asksAt(32, 34, 32), 'yes', 10000, { cost: 102_677_200, payout: 100_000_000, flagged: false }],
    ['bids 36¢, 38¢, 32¢, one NO of each', bidsAt(36, 38, 32), 'no', 100, { cost: 2_018_152, payout: 2_000_000, flagged: false }],
    ['bids 36¢, 38¢, 32¢, 100 NO of each', bidsAt(36, 38, 32), 'no', 10000, { cost: 198_845_200, payout: 200_000_000, flagged: true, profit: 1_154_800 }],
  ])('%s', (_label, markets, side, quantity, expected) => {
    const r = arb(markets, quantity);
    if (r.kind !== 'value') throw new Error(`withheld: ${r.reason}`);
    const s = r.value[side];
    if (s.kind !== 'value') throw new Error(`side withheld: ${s.reason}`);
    expect(s.value).toMatchObject(expected);
    expect(s.value.profit).toBe(expected.payout - expected.cost);
    // The other side has empty asks in these books: "not enough size", not flagged.
    expect(r.value[side === 'yes' ? 'no' : 'yes']).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
  });
});

describe('the arbitrage flag: gates and comparisons', () => {
  it('isn’t flagged on an event that isn’t proven, even with asks under $1', () => {
    expect(arb(asksAt(30, 30, 30), 10000, { kind: 'not-proven', reason: 'grid', grid: { kind: 'gap', at: '71' } })).toEqual({
      kind: 'withheld',
      reason: 'not-proven',
    });
    expect(arb(asksAt(30, 30, 30), 10000, { kind: 'not-proven', reason: 'skipped-markets' })).toEqual({ kind: 'withheld', reason: 'skipped-markets' });
  });

  it('isn’t flagged for markets other than the ones the proof checked', () => {
    const three = tickersOf(3);
    expect(arb(asksAt(30, 30, 30), 10000, provenFor(three.slice(0, 2)))).toEqual({ kind: 'withheld', reason: 'not-proven' }); // a market the proof never saw
    expect(arb(asksAt(30, 30), 10000, provenFor(three))).toEqual({ kind: 'withheld', reason: 'not-proven' }); // a market missing
    expect(arb(asksAt(30, 30, 30), 10000, provenFor(['KXSYNV-1', 'KXSYNV-2', 'KXSYNV-9']))).toEqual({ kind: 'withheld', reason: 'not-proven' }); // another one
    expect(arb(asksAt(30, 30, 30), 10000, provenFor([...three].reverse())).kind).toBe('value'); // the same ones, in any order
  });

  it('isn’t flagged once a market’s strike type or bounds differ from the ones the proof checked', () => {
    const named = asksAt(30, 30, 30).map((m, i) => ({ ...m, ...keyOf(`KXSYNV-${i + 1}`) }));
    const flag = (markets: typeof named) => arbitrage({ proof: provenFor(tickersOf(3)), markets, fee: FEE, quantity: 10000, grid: CENT_GRID });
    expect(flag(named).kind).toBe('value');
    const moved = (change: Partial<ProofKey>) => named.map((m, i) => (i === 1 ? { ...m, ...change } : m));
    for (const change of [{ strikeType: 'greater' }, { floorStrike: '11' }, { capStrike: null }]) {
      expect(flag(moved(change))).toEqual({ kind: 'withheld', reason: 'not-proven' });
    }
  });

  it('flags neither side with an empty ask, or a book too thin for the size', () => {
    const empty = arb([...asksAt(30, 30), market([])], 10000);
    expect(empty.kind === 'value' && empty.value.yes).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
    const thin = arb([...asksAt(30, 30), market([lvl(30, 50)])], 10000);
    expect(thin.kind === 'value' && thin.value.yes).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
  });

  it('is withheld by a market that pays a fraction, a book that can’t be used, or a fee problem', () => {
    const fraction = market([lvl(30, 1000)], [], { payout: { kind: 'fraction', reason: 'custom-strike' } });
    expect(arb([...asksAt(30, 30), fraction], 100)).toEqual({ kind: 'withheld', reason: 'not-one-dollar' });
    const unknown = market([lvl(30, 1000)], [], { payout: { kind: 'unknown', fields: ['notional_value'] } });
    expect(arb([...asksAt(30, 30), unknown], 100)).toEqual({ kind: 'withheld', reason: 'payout-unknown' });
    expect(arb([...asksAt(30), unknown, fraction], 100)).toEqual({ kind: 'withheld', reason: 'not-one-dollar' }); // a known fraction over an unknown one
    expect(arb([...asksAt(30, 30), market([lvl(30, 1000)], [], { live: false })], 100)).toEqual({ kind: 'withheld', reason: 'price-unusable' });
    expect(arb(asksAt(30, 30, 30), 100, undefined, { kind: 'withheld', reason: 'fee-type-not-supported' })).toEqual({
      kind: 'withheld',
      reason: 'fee-type-not-supported',
    });
  });

  it('flags only when Σ Kᵢ is strictly under the payout', () => {
    expect(arbitrageSide('yes', [400_000, 300_000, 300_000], 100)).toEqual({ cost: 1_000_000, payout: 1_000_000, profit: 0, flagged: false });
    expect(arbitrageSide('yes', [400_000, 300_000, 299_999], 100)).toEqual({ cost: 999_999, payout: 1_000_000, profit: 1, flagged: true });
  });

  it('flags the NO side only when Σ Kᵢ is strictly under its payout', () => {
    expect(arbitrageSide('no', [1_000_000, 500_000, 500_000], 100)).toEqual({ cost: 2_000_000, payout: 2_000_000, profit: 0, flagged: false });
    expect(arbitrageSide('no', [1_000_000, 500_000, 499_999], 100)).toMatchObject({ profit: 1, flagged: true });
  });

  it('isn’t flagged on an event with no markets, though a proof of none would cover it', () => {
    expect(arbitrage({ proof: provenFor([]), markets: [], fee: FEE, quantity: 100, grid: CENT_GRID })).toEqual({ kind: 'withheld', reason: 'not-proven' });
  });

  it('refuses what is not a set of costs: fewer than 2, or one that is negative or not whole (a programming error)', () => {
    expect(() => arbitrageSide('yes', [], 100)).toThrow(RangeError);
    expect(() => arbitrageSide('yes', [900_000], 100)).toThrow(RangeError);
    expect(() => arbitrageSide('no', [400_000, -1], 100)).toThrow(RangeError);
    expect(() => arbitrageSide('yes', [400_000, Number.NaN], 100)).toThrow(RangeError);
    expect(() => arbitrageSide('yes', [400_000, 300_000.5], 100)).toThrow(RangeError);
    expect(arbitrageSide('yes', [0, 0], 100).flagged).toBe(true);
  });

  it('pays q × 10000 × (n − 1) on the NO side', () => {
    expect(arbitrageSide('no', [600_000, 700_000, 690_000], 100)).toEqual({ cost: 1_990_000, payout: 2_000_000, profit: 10_000, flagged: true });
    expect(arbitrageSide('no', [600_000, 700_000, 690_000, 900_000], 100)).toMatchObject({ payout: 3_000_000, profit: 110_000 });
  });
});

// ---- Fractional Kelly ---------------------------------------------------------------------------------------------

interface KellyCase {
  pi?: number;
  side?: Side;
  asks?: Level[];
  bids?: Level[];
  ref?: number;
  portfolio?: number | null;
  typed?: number | null;
  positions?: PositionsState;
  caps?: KellyCaps;
  payout?: PayoutResult;
  fee?: Valued<Fee>;
  live?: boolean;
  /** λ; default 0.25. */
  fraction?: number;
  /** Replaces π, for a withheld one. */
  probability?: Valued<number>;
}

/** π 0.45, YES at 40¢ in a deep book, multiplier 1, portfolio $2,000, λ 0.25, reference size 1, unless said. */
function kellyFor(o: KellyCase = {}): KellyResult {
  return kelly({
    side: o.side ?? 'yes',
    probability: o.probability ?? known(o.pi ?? 0.45),
    market: market(o.asks ?? [lvl(40, DEEP)], o.bids ?? [], { payout: o.payout, live: o.live }),
    fee: o.fee ?? FEE,
    referenceQuantity: o.ref ?? 100,
    grid: CENT_GRID,
    positions: o.positions ?? { kind: 'read', holdsAny: false },
    typedBankroll: o.typed ?? null,
    portfolioValue: o.portfolio === undefined ? 2_000_000_000 : o.portfolio,
    fraction: o.fraction ?? 0.25,
    caps: o.caps,
  });
}

function sized(r: KellyResult): KellySize {
  if (r.kind !== 'value') throw new Error(`withheld: ${r.reason}`);
  return r.value;
}

const costOf = (asks: Level[], quantity: number) => purchaseCost(asks, quantity, ONE_FEE.multiplier, CENT_GRID)?.cost;

describe('Kelly: the examples', () => {
  it('reference size 1: 48.31 contracts costing $20.150439', () => {
    const k = sized(kellyFor());
    near(k.referenceCost, 0.4269);
    near(k.fullKelly, 0.040307);
    near(k.usedFraction, 0.010077);
    expect(k).toMatchObject({ referenceQuantity: 100, stake: 20_153_550, quantity: 4831, cost: 20_150_439, cappedByBook: false });
    expect(costOf([lvl(40, DEEP)], 4832)).toBe(20_154_608); // 48.32 would be over the stake
  });

  it('reference size 100: 67.86 contracts costing $28.300834', () => {
    const k = sized(kellyFor({ ref: 10000 }));
    near(k.referenceCost, 0.417);
    near(k.fullKelly, 0.056604);
    near(k.usedFraction, 0.014151);
    expect(k).toMatchObject({ stake: 28_301_886, quantity: 6786, cost: 28_300_834 });
    expect(costOf([lvl(40, DEEP)], 6787)).toBe(28_305_003);
  });

  it('stops the walk before a level above π: 100 at 40¢, then 60¢', () => {
    const k = sized(kellyFor({ asks: [lvl(40, 100), lvl(60, DEEP)], ref: 10000, portfolio: 20_000_000_000 }));
    near(k.referenceCost, 0.417);
    near(k.fullKelly, 0.056604);
    expect(k).toMatchObject({ stake: 283_018_867, quantity: 10000, cost: 41_700_000, cappedByBook: true });
    near(k.expectedValue, 3_300_000, 1); // $45.00 − $41.70, to a money unit
  });

  it('prices a thin book at its whole depth: 20 contracts at 40¢, reference size 100', () => {
    const k = sized(kellyFor({ asks: [lvl(40, 20)], ref: 10000 }));
    expect(k.referenceQuantity).toBe(2000);
    near(k.referenceCost, 0.4174); // $8.348 ÷ 20
    near(k.fullKelly, 0.055956);
    expect(k).toMatchObject({ stake: 27_978_029, quantity: 2000, cost: 8_348_000, cappedByBook: true });
  });

  it('shows "stake below the smallest order" for a small bankroll', () => {
    // The stake is $0.010076; the smallest order, 0.01 contracts, costs $0.014169.
    expect(kellyFor({ portfolio: 1_000_000 })).toEqual({ kind: 'withheld', reason: 'stake-below-smallest-order' });
    expect(costOf([lvl(40, DEEP)], 1)).toBe(14_169);
  });
});

describe('Kelly: the walk and the expected value’s peak', () => {
  it('doesn’t walk a level at exactly π: 100 at 40¢, then 45¢', () => {
    const k = sized(kellyFor({ asks: [lvl(40, 100), lvl(45, DEEP)], ref: 10000, portfolio: 20_000_000_000 }));
    expect(k).toMatchObject({ quantity: 10000, cost: 41_700_000, cappedByBook: true });
  });

  it('stops at the expected value’s peak: 100 at 40¢, then 100 at 44¢ that each lose money once fees count', () => {
    const asks = [lvl(40, 100), lvl(44, 100)];
    const k = sized(kellyFor({ asks, ref: 10000, portfolio: 20_000_000_000 }));
    expect(k).toMatchObject({ quantity: 10000, cost: 41_700_000, cappedByBook: false });
    near(k.expectedValue, 3_300_000, 1);
    // Not 200, which costs $87.4348 and has a lower expected value, $2.5652.
    expect(costOf(asks, 20000)).toBe(87_434_800);
    near(0.45 * 20000 * 10_000 - 87_434_800, 2_565_200, 1);
  });

  it('counts the fill bound in the peak: a level whose edge is under one money unit a contract is left out', () => {
    // A multiplier of 0.001: the 60¢ level's exact fee is 0.168 a 0.01 contract. π = 0.60006 leaves 0.432 over ask and fee, less than the 1 for a fill.
    const fee: Valued<Fee> = { kind: 'value', value: { ...ONE_FEE, multiplier: { units: 1n, scale: 3 } } };
    const k = sized(kellyFor({ fee, pi: 0.60006, asks: [lvl(40, 1), lvl(60, 1)], ref: 100, typed: 100_000_000_000 }));
    expect(k).toMatchObject({ quantity: 100, cappedByBook: false });
  });

  it('stops at a level whose contracts add exactly nothing: 10¢ asks at π 0.1064 earn 0 after a 63 fee and a 1 fill', () => {
    const k = sized(kellyFor({ pi: 0.1064, asks: [lvl(5, 1), lvl(10, 1)], ref: 100, typed: 100_000_000_000 }));
    expect(k.quantity).toBe(100);
  });

  it('gives the largest quantity a spend cap allows, one whose cost equals the cap exactly included', () => {
    const cap = costOf([lvl(40, DEEP)], 3000)!;
    expect(sized(kellyFor({ caps: { spend: cap } }))).toMatchObject({ quantity: 3000, cost: cap, cutBySpendCap: true });
  });

  it('gives no quantity when the fixed cent outweighs the edge at the stake’s size', () => {
    // A $10 bankroll stakes $0.100767, which buys 0.21 contracts at $0.097549: worth $0.0945, so below 0. A $15 one buys 0.33.
    expect(kellyFor({ portfolio: 10_000_000 })).toEqual({ kind: 'withheld', reason: 'stake-below-smallest-order' });
    const k = sized(kellyFor({ portfolio: 15_000_000 }));
    expect(k).toMatchObject({ stake: 151_151, quantity: 33, cost: 147_577 });
    expect(k.expectedValue).toBeGreaterThanOrEqual(0);
  });

  it('sizes NO from the YES bids', () => {
    const k = sized(kellyFor({ side: 'no', asks: [], bids: [lvl(60, DEEP)] }));
    expect(k).toMatchObject({ side: 'no', stake: 20_153_550, quantity: 4831, cost: 20_150_439 });
  });
});

describe('Kelly: when it shows', () => {
  const position = (ticker: string, contracts: number): MarketPosition => ({
    ticker,
    exchangeIndex: 0,
    position: contracts * 100,
    totalTraded: null,
    marketExposure: null,
    realizedPnl: null,
    feesPaid: null,
    lastUpdatedTs: null,
  });

  it.each<[string, KellyCase, string]>([
    ['π 0.40 against a cost of 0.4269', { pi: 0.4 }, 'no-edge'],
    ['π 0.4269 against a cost of 0.4269, equal', { pi: 0.4269 }, 'no-edge'],
    ['a position in another market of the event', { positions: positionsRead({ markets: [position('KXSYNK-26NOV11-B2', 3)], events: [] }) }, 'holds-position'],
    ['a position in this market', { positions: positionsRead({ markets: [position('KXSYNK-26NOV11-B1', -1)], events: [] }) }, 'holds-position'],
    ['a failed positions read', { positions: { kind: 'failed' } }, 'positions-not-yet-known'],
    ['a positions read still in flight', { positions: { kind: 'in-flight' } }, 'positions-not-yet-known'],
    ['no typed bankroll and a failed balance', { portfolio: null }, 'no-bankroll'],
    ['a market that pays a fraction', { payout: { kind: 'fraction', reason: 'market-type' } }, 'not-one-dollar'],
    ['a market whose payout can’t be read', { payout: { kind: 'unknown', fields: ['notional_value'] } }, 'payout-unknown'],
    ['an unknown fee', { fee: { kind: 'withheld', reason: 'fee-unknown' } }, 'fee-unknown'],
    ['a book that isn’t live', { live: false }, 'price-unusable'],
    ['an empty ask', { asks: [] }, 'not-enough-size'],
  ])('no size with %s', (_label, setup, reason) => {
    expect(kellyFor(setup)).toEqual({ kind: 'withheld', reason });
  });

  it('gives a size after a fully exited position (0)', () => {
    const k = sized(kellyFor({ positions: positionsRead({ markets: [position('KXSYNK-26NOV11-B1', 0)], events: [] }) }));
    expect(k.quantity).toBe(4831);
  });

  it('lets a typed bankroll win over the portfolio value', () => {
    const k = sized(kellyFor({ typed: 1_000_000_000, portfolio: 2_000_000_000 }));
    expect(k).toMatchObject({ bankroll: 1_000_000_000, stake: 10_076_775 });
  });

  it('uses a typed bankroll when the balance couldn’t be read', () => {
    expect(sized(kellyFor({ typed: 1_000_000_000, portfolio: null }))).toMatchObject({ bankroll: 1_000_000_000, stake: 10_076_775 });
  });

  it('gives no size for a bankroll of 0, typed or from the portfolio: the stake is below the smallest order', () => {
    expect(kellyFor({ typed: 0 })).toEqual({ kind: 'withheld', reason: 'stake-below-smallest-order' });
    expect(kellyFor({ portfolio: 0 })).toEqual({ kind: 'withheld', reason: 'stake-below-smallest-order' });
  });

  it('carries a withheld probability through, with its reason', () => {
    expect(kellyFor({ probability: { kind: 'withheld', reason: 'not-proven' } })).toEqual({ kind: 'withheld', reason: 'not-proven' });
    expect(kellyFor({ probability: { kind: 'withheld', reason: 'out-of-date' } })).toEqual({ kind: 'withheld', reason: 'out-of-date' });
  });
});

describe('Kelly: values the owner typed that can’t be used', () => {
  const invalid = { kind: 'withheld', reason: 'input-invalid' };

  it.each([
    ['NaN', Number.NaN],
    ['above 1', 1.5],
    ['below 0', -0.1],
    ['infinite', Infinity],
  ])('withholds a probability that is %s', (_label, pi) => {
    expect(kellyFor({ pi })).toEqual(invalid);
  });

  it.each([
    ['NaN', Number.NaN],
    ['fractional', 1.5],
    ['negative', -1],
    ['infinite', Infinity],
  ])('withholds a typed bankroll that is %s, and doesn’t fall back to the portfolio', (_label, typed) => {
    expect(kellyFor({ typed, portfolio: 2_000_000_000 })).toEqual(invalid);
  });

  it.each([
    ['NaN', Number.NaN],
    ['fractional', 1.5],
    ['negative', -1],
  ])('withholds a portfolio value that is %s', (_label, portfolio) => {
    expect(kellyFor({ portfolio })).toEqual(invalid);
  });

  it.each([
    ['a negative size cap', { size: -1 }],
    ['a NaN size cap', { size: Number.NaN }],
    ['a fractional size cap', { size: 1.5 }],
    ['a negative spend cap', { spend: -1 }],
    ['a NaN spend cap', { spend: Number.NaN }],
  ])('withholds %s', (_label, caps) => {
    expect(kellyFor({ caps })).toEqual(invalid);
  });

  it('accepts a cap of 0, which leaves no size', () => {
    expect(sized(kellyFor({ caps: { size: 0 } })).quantity).toBe(0);
    expect(sized(kellyFor({ caps: { spend: 0 } })).quantity).toBe(0);
  });

  it('throws only for a programming error: a Kelly fraction outside 0 to 1 or a reference size that isn’t a count', () => {
    expect(() => kellyFor({ fraction: 1.5 })).toThrow(RangeError);
    expect(() => kellyFor({ fraction: Number.NaN })).toThrow(RangeError);
    expect(() => kellyFor({ ref: 0 })).toThrow(RangeError);
  });

  it('puts no bankroll or other money figure in an error message', () => {
    const runs = [() => kellyFor({ fraction: 1.5, typed: 123_456_789 }), () => arbitrageSide('yes', [987_654, -987_654], 100)];
    for (const run of runs) {
      let message = '';
      try {
        run();
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toMatch(/123456789|987654/);
    }
  });
});

describe('Kelly: a multiplier of 0 and the boundaries', () => {
  it('buys both levels: 35¢ × 100 and 40¢ × 100 at π 0.40005 gives 200 contracts, with no fee and no fill bound', () => {
    const k = sized(kellyFor({ fee: ZERO_FEE, pi: 0.40005, asks: [lvl(35, 100), lvl(40, 100)], typed: 1_000_000_000_000, fraction: 1 }));
    expect(k).toMatchObject({ quantity: 20000, price: 75_000_000, feeBound: 0, cost: 75_000_000, cappedByBook: true });
    near(k.expectedValue, 5_010_000, 1e-3);
  });

  /** The typed bankroll, found by scanning, at which the stake is exactly `target` (λ = 1). */
  function bankrollFor(target: number, pi: number): number {
    const f = sized(kellyFor({ pi, typed: 1_000_000_000, fraction: 1 })).fullKelly;
    const from = Math.ceil(target / f);
    for (let b = from - 5; b < from + 200; b++) {
      if (Math.floor(f * b) === target) return b;
    }
    throw new Error('no bankroll gives that stake');
  }

  it('keeps a size whose cost equals the stake exactly, and loses it with a stake one unit lower', () => {
    const asks = [lvl(40, DEEP)];
    const stake = costOf(asks, 50) as number;
    const at = sized(kellyFor({ pi: 0.45, asks, typed: bankrollFor(stake, 0.45), fraction: 1 }));
    expect(at).toMatchObject({ stake, quantity: 50, cost: stake });
    const below = sized(kellyFor({ pi: 0.45, asks, typed: bankrollFor(stake - 1, 0.45), fraction: 1 }));
    expect(below.quantity).toBe(49);
    expect(below.cost).toBeLessThanOrEqual(stake - 1);
  });

  it('keeps a size whose expected value is exactly 0, and shows it as a size', () => {
    // 0.5 contracts at 40¢ cost 218,450 and are worth 0.4369 × 50 × 10000 = 218,450.
    const pi = 0.4369;
    const k = sized(kellyFor({ pi, typed: bankrollFor(costOf([lvl(40, DEEP)], 50) as number, pi), fraction: 1 }));
    expect(k).toMatchObject({ quantity: 50, cost: 218_450, expectedValue: 0 });
  });
});

describe('Kelly: a huge book level can’t make it throw', () => {
  const huge = [{ price: 4000, qty: 1e13 }];

  it('sizes the same as a deep book: the search is bounded by what the stake can buy', () => {
    expect(kellyFor({ asks: huge })).toEqual(kellyFor());
  });

  it('copes with a spend cap, and with a bankroll so large that its stake outruns what the search counts', () => {
    expect(sized(kellyFor({ asks: huge, caps: { spend: 10_000_000 } }))).toMatchObject({ quantity: 2396, cutBySpendCap: true });
    const k = sized(kellyFor({ asks: huge, pi: 0.9, fraction: 1, typed: Number.MAX_SAFE_INTEGER }));
    expect(k.quantity).toBeGreaterThan(0);
    expect(k.quantity).toBeLessThanOrEqual(1e13);
    expect(Number.isSafeInteger(k.cost)).toBe(true);
  });

  it('copes with a huge level in expected value', () => {
    expect(ev({ market: market(huge), quantity: 1e6 }).kind).toBe('value');
  });
});

describe('Kelly: the caps (the first example, 48.31 contracts)', () => {
  it.each<[string, KellyCaps, { quantity: number; cost?: number; cutBySizeCap: boolean; cutBySpendCap: boolean }]>([
    ['a size cap of 30 contracts', { size: 3000 }, { quantity: 3000, cutBySizeCap: true, cutBySpendCap: false }],
    ['a size cap of 48.31 contracts, equal', { size: 4831 }, { quantity: 4831, cutBySizeCap: false, cutBySpendCap: false }],
    ['a spend cap of $10.00', { spend: 10_000_000 }, { quantity: 2396, cost: 9_998_924, cutBySizeCap: false, cutBySpendCap: true }],
    ['a spend cap of $20.150439, the cost', { spend: 20_150_439 }, { quantity: 4831, cost: 20_150_439, cutBySizeCap: false, cutBySpendCap: false }],
    ['both caps, the spend cap lower', { size: 3000, spend: 10_000_000 }, { quantity: 2396, cutBySizeCap: false, cutBySpendCap: true }],
  ])('%s', (_label, caps, expected) => {
    expect(sized(kellyFor({ caps }))).toMatchObject(expected);
  });

  it('prices the spend cap’s next quantity over it', () => {
    expect(costOf([lvl(40, DEEP)], 2397)).toBe(10_003_093);
  });

  it('keeps the rule for the size shown: a cap that leaves a negative expected value leaves no size', () => {
    // 0.05 contracts cost $0.030845 against $0.0225 expected.
    expect(sized(kellyFor({ caps: { size: 5 } }))).toMatchObject({ quantity: 0, cost: 0, cutBySizeCap: true });
  });
});

// ---- A fee problem holds back the fee-based numbers -----------------------------------------------------

describe('a fee problem withholds expected value, Kelly and the arbitrage flag', () => {
  const T = 1_800_000_000;
  const series: Series = {
    ticker: 'KXSYNV',
    title: 'Synthetic',
    category: 'Synthetic',
    tags: [],
    frequency: 'daily',
    feeType: 'quadratic',
    feeMultiplier: '1',
    exchangeIndex: 0,
    settlementSources: '[]',
    lastUpdatedTs: null,
  };
  const event: KalshiEvent = {
    eventTicker: 'KXSYNV-26NOV11',
    seriesTicker: 'KXSYNV',
    title: 'Synthetic',
    subTitle: '',
    category: 'Synthetic',
    exchangeIndex: 0,
    mutuallyExclusive: true,
    collateralReturnType: '',
    strikePeriod: '',
    settlementSources: '[]',
    lastUpdatedTs: null,
    feeTypeOverride: null,
    feeMultiplierOverride: null,
  };
  const feeFor = (over: Partial<Series>) =>
    resolveFee({
      now: T,
      event: { value: event, readAt: T },
      series: { value: { ...series, ...over }, readAt: T },
      eventFeeChanges: { value: { changes: [], skipped: 0 }, readAt: T },
      seriesFeeChanges: { value: { changes: [], skipped: 0 }, readAt: T },
      updates: [],
    });

  it.each<[string, Partial<Series>, string]>([
    ['a flat fee', { feeType: 'flat' }, 'fee-type-not-supported'],
    ['an unknown type', { feeType: 'margin_market_maker_program_fees' }, 'fee-unknown'],
    ['an empty series multiplier', { feeMultiplier: '' }, 'fee-unknown'],
  ])('%s', (_label, over, reason) => {
    const fee = feeFor(over);
    const withheld = { kind: 'withheld', reason };
    expect(ev({ fee })).toEqual(withheld);
    expect(kellyFor({ fee })).toEqual(withheld);
    expect(arb(asksAt(30, 33, 30), 10000, undefined, fee)).toEqual(withheld);
  });
});
