import { describe, expect, it } from 'vitest';
import { BANDS, FEE, PAYS } from './pricing-test-support';
import type { Level } from '../live/order-book';
import { CENT_GRID, purchaseCost, type Fee } from './fees';
import { legsCost, type Leg, type LegMarket, type LegsCost, type LegsResult } from './legs';
import type { PayoutResult, Valued, WithheldReason } from './types';
import { sideAsks, sideBids } from './value';

// Every value is invented. Prices in $0.0001, quantities in
// 0.01 contracts, money in $0.000001. With a multiplier of 1 and the cent grid, an order's fee bound is
// ⌈7 × Σ c × p × (10000 − p) / 10⁶⌉ + Σ c + 10000.


function market(asks: Level[], bids: Level[], over: { status?: string; live?: boolean; payout?: PayoutResult; bands?: LegMarket['priceBands'] } = {}): LegMarket {
  return {
    payout: over.payout ?? PAYS,
    status: over.status ?? 'active',
    book: { live: over.live ?? true, bids, asks },
    priceBands: over.bands === undefined ? BANDS : over.bands,
  };
}

/** YES asks 100 at $0.40 and 200 at $0.45; YES bids 150 at $0.38 and 300 at $0.35. */
const M1 = () => market([{ price: 4000, qty: 100 }, { price: 4500, qty: 200 }], [{ price: 3800, qty: 150 }, { price: 3500, qty: 300 }]);

const buy = (over: Partial<Leg> = {}): Leg => ({ ticker: 'KXSYNV-1', side: 'yes', quantity: 100, price: null, ...over });

function run(legs: Leg[], markets: Array<[string, LegMarket]> = [['KXSYNV-1', M1()]], fee: Valued<Fee> = FEE) {
  return legsCost({ legs, markets: new Map(markets), fee, grid: CENT_GRID });
}

/** A refusal, with the index of the leg it is about (null: none, the fee). */
const refused = (reason: WithheldReason, leg: number | null) => ({ kind: 'withheld', reason, leg });

function ok(r: LegsResult): LegsCost {
  if (r.kind !== 'value') throw new Error(`withheld: ${r.reason}`);
  return r.value;
}

describe('legsCost: buying', () => {
  it('prices one live leg like purchaseCost: 100 YES at $0.40 is 400000 + 26900', () => {
    const r = ok(run([buy()]));
    expect(r.orders).toEqual([{ ticker: 'KXSYNV-1', side: 'yes', quantity: 100, typedPrice: null, price: 400_000, feeBound: 26_900, cost: 426_900 }]);
    expect(r.cost).toBe(426_900);
    const direct = purchaseCost(sideAsks(M1().book, 'yes'), 100, { units: 1n, scale: 0 }, CENT_GRID);
    expect(direct?.cost).toBe(426_900);
  });

  it('combines two legs on the same market and side into one order with one fee bound', () => {
    // 100 at 4000 and 100 at 4500: price 400000 + 450000; fee ⌈7 × (2.4e9 + 2.475e9) / 1e6⌉ = 34125, + 200 fills + 10000.
    const r = ok(run([buy(), buy()]));
    expect(r.orders).toHaveLength(1);
    expect(r.orders[0]).toMatchObject({ quantity: 200, price: 850_000, feeBound: 44_325, cost: 894_325 });
    expect(r.cost).toBe(894_325);
  });

  it('keeps legs on different sides apart, and sums their costs', () => {
    // NO takes 10000 − each YES bid: 100 at 6200: 620000 + (16492 + 100 + 10000).
    const r = ok(run([buy(), buy({ side: 'no' })]));
    expect(r.orders.map((o) => [o.side, o.cost])).toEqual([['yes', 426_900], ['no', 646_592]]);
    expect(r.cost).toBe(1_073_492);
  });

  it('keeps a typed-price leg apart from a live one on the same market and side, in the order of the first leg', () => {
    const r = ok(run([buy({ price: 4100 }), buy()]));
    expect(r.orders.map((o) => [o.typedPrice, o.cost])).toEqual([[4100, 437_033], [null, 426_900]]);
  });

  it('prices a typed price as quantity × price plus one fee bound at that price', () => {
    // 100 at 4100: 410000; fee ⌈7 × 100 × 4100 × 5900 / 1e6⌉ = 16933, + 100 + 10000.
    const r = ok(run([buy({ price: 4100 })]));
    expect(r.orders[0]).toEqual({ ticker: 'KXSYNV-1', side: 'yes', quantity: 100, typedPrice: 4100, price: 410_000, feeBound: 27_033, cost: 437_033 });
  });

  it('combines legs with the same typed price, and no fee at a multiplier of 0', () => {
    const free: Valued<Fee> = { kind: 'value', value: { ...(FEE as { value: Fee }).value, multiplier: { units: 0n, scale: 0 } } };
    const r = ok(run([buy({ price: 4100 }), buy({ price: 4100, quantity: 50 })], undefined, free));
    expect(r.orders).toEqual([{ ticker: 'KXSYNV-1', side: 'yes', quantity: 150, typedPrice: 4100, price: 615_000, feeBound: 0, cost: 615_000 }]);
  });

  it('refuses a typed price off the tick bands as input-invalid, and one with unknown bands as price-unusable', () => {
    expect(run([buy({ price: 4150 })])).toEqual(refused('input-invalid', 0));
    expect(run([buy({ price: 10_000 })])).toEqual(refused('input-invalid', 0));
    expect(run([buy({ price: 4100 })], [['KXSYNV-1', market([{ price: 4000, qty: 100 }], [], { bands: null })]])).toEqual(refused('price-unusable', 0));
  });
});

describe('legsCost: gates', () => {
  const thin = market([{ price: 4000, qty: 300 }], [{ price: 3800, qty: 150 }]);
  it.each<[string, Leg[], Array<[string, LegMarket]> | undefined, Valued<Fee> | undefined, string, number | null]>([
    ['a market that is missing', [buy({ ticker: 'KXSYNV-9' })], undefined, undefined, 'input-invalid', 0],
    ['a market that pays a fraction', [buy()], [['KXSYNV-1', market([{ price: 4000, qty: 100 }], [], { payout: { kind: 'fraction', reason: 'notional' } })]], undefined, 'not-one-dollar', 0],
    ['a payout that can’t be read', [buy()], [['KXSYNV-1', market([{ price: 4000, qty: 100 }], [], { payout: { kind: 'unknown', fields: ['notional_value'] } })]], undefined, 'payout-unknown', 0],
    ['a withheld fee', [buy()], undefined, { kind: 'withheld', reason: 'fee-unknown' }, 'fee-unknown', null],
    ['a market that isn’t active', [buy()], [['KXSYNV-1', market([{ price: 4000, qty: 100 }], [], { status: 'paused' })]], undefined, 'price-unusable', 0],
    ['a book that isn’t live', [buy()], [['KXSYNV-1', market([{ price: 4000, qty: 100 }], [], { live: false })]], undefined, 'price-unusable', 0],
    ['a crossed book', [buy()], [['KXSYNV-1', market([{ price: 4900, qty: 100 }], [{ price: 5000, qty: 100 }])]], undefined, 'price-unusable', 0],
    ['too little size', [buy({ quantity: 301 })], [['KXSYNV-1', thin]], undefined, 'not-enough-size', 0],
    ['a quantity of 0', [buy({ quantity: 0 })], undefined, undefined, 'input-invalid', 0],
    ['a fractional quantity', [buy({ quantity: 1.5 })], undefined, undefined, 'input-invalid', 0],
    ['a typed price that is not a whole number', [buy({ price: 4100.5 })], undefined, undefined, 'input-invalid', 0],
  ])('%s withholds with its reason and its leg', (_label, legs, markets, fee, reason, leg) => {
    expect(run(legs, markets, fee)).toEqual(refused(reason as WithheldReason, leg));
  });

  it('withholds the whole result when only the second order fails', () => {
    expect(run([buy(), buy({ side: 'no', quantity: 1000 })])).toEqual(refused('not-enough-size', 1));
  });
});

describe('legsCost: close now', () => {
  it('sells YES at the YES bids and NO at 10000 − each YES ask, after fees', () => {
    const r = ok(run([buy(), buy({ side: 'no' })]));
    // YES 100 at 3800: 380000, fee 16492 + 100 + 10000. NO 100 at 6000: 600000, fee 16800 + 100 + 10000.
    expect(r.closeNow).toEqual({ kind: 'value', value: { proceeds: 980_000, feeBound: 53_492, value: 926_508 } });
  });

  it('walks the bids for a larger quantity: 200 YES takes 150 at 3800 and 50 at 3500', () => {
    // proceeds 570000 + 175000 = 745000; fee ⌈7 × (150 × 3800 × 6200 + 50 × 3500 × 6500) / 1e6⌉ = ⌈7 × 4.6715e9 / 1e6⌉ = 32701, + 200 + 10000.
    const r = ok(run([buy({ quantity: 200 })]));
    expect(r.closeNow).toEqual({ kind: 'value', value: { proceeds: 745_000, feeBound: 42_901, value: 702_099 } });
  });

  it('closes a typed-price order at the live bids', () => {
    const r = ok(run([buy({ price: 4100 })]));
    expect(r.closeNow).toEqual({ kind: 'value', value: { proceeds: 380_000, feeBound: 26_592, value: 353_408 } });
  });

  it('is withheld as not-enough-size when the YES bids are thin, while the cost still shows', () => {
    const m = market([{ price: 4000, qty: 300 }], [{ price: 3800, qty: 150 }]);
    const r = ok(run([buy({ quantity: 200 })], [['KXSYNV-1', m]]));
    expect(r.cost).toBe(200 * 4000 + 7 * 200 * 4000 * 6000 / 1e6 + 200 + 10_000);
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
  });

  it('is withheld as not-enough-size when the NO bids (10000 − the YES asks) are thin', () => {
    const m = market([{ price: 4000, qty: 100 }], [{ price: 3800, qty: 500 }]);
    const r = ok(run([buy({ side: 'no', quantity: 200 })], [['KXSYNV-1', m]]));
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
  });

  it('is withheld as not-enough-size when a side has no bids at all', () => {
    const r = ok(run([buy()], [['KXSYNV-1', market([{ price: 4000, qty: 100 }], [])]]));
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
  });

  it('is withheld as price-unusable for a typed-price order on a book that is not live', () => {
    const r = ok(run([buy({ price: 4100 })], [['KXSYNV-1', market([{ price: 4000, qty: 100 }], [{ price: 3800, qty: 100 }], { live: false })]]));
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'price-unusable' });
  });
});

const MAX = Number.MAX_SAFE_INTEGER;
const M2 = (over: Parameters<typeof market>[2] = {}) => market([{ price: 4000, qty: 100 }, { price: 4500, qty: 200 }], [{ price: 3800, qty: 150 }, { price: 3500, qty: 300 }], over);
const FRACTION: PayoutResult = { kind: 'fraction', reason: 'notional' };
const UNKNOWN: PayoutResult = { kind: 'unknown', fields: ['notional_value'] };
const FEE_UNKNOWN: Valued<Fee> = { kind: 'withheld', reason: 'fee-unknown' };

describe('legsCost: orders, by market, side and price source', () => {
  it('keeps legs at different typed prices apart: 100 at 4100 and 100 at 4200', () => {
    // 4100: 410000 + (16933 + 100 + 10000) = 437033. 4200: 420000 + (⌈7 × 100 × 4200 × 5800 / 1e6⌉ = 17052, + 100 + 10000) = 447152.
    const r = ok(run([buy({ price: 4100 }), buy({ price: 4200 })]));
    expect(r.orders.map((o) => [o.typedPrice, o.quantity, o.cost])).toEqual([[4100, 100, 437_033], [4200, 100, 447_152]]);
    expect(r.cost).toBe(884_185);
  });

  it('keeps legs on two markets and the same side apart, with a fee bound and a close-now fee bound for each', () => {
    const r = ok(run([buy(), buy({ ticker: 'KXSYNV-2' })], [['KXSYNV-1', M1()], ['KXSYNV-2', M1()]]));
    expect(r.orders.map((o) => [o.ticker, o.quantity, o.cost])).toEqual([['KXSYNV-1', 100, 426_900], ['KXSYNV-2', 100, 426_900]]);
    expect(r.cost).toBe(853_800);
    // each market sells 100 at 3800: 380000 and a fee bound of 26592; together 760000, 53184.
    expect(r.closeNow).toEqual({ kind: 'value', value: { proceeds: 760_000, feeBound: 53_184, value: 706_816 } });
  });

  it('prices a typed order of 3 contracts with its quantity: 300 at 4100 is 1230000 + 61099', () => {
    // fee ⌈7 × 300 × 4100 × 5900 / 1e6⌉ = 50799, + 300 fills + 10000.
    const r = ok(run([buy({ quantity: 300, price: 4100 })]));
    expect(r.orders[0]).toMatchObject({ quantity: 300, price: 1_230_000, feeBound: 61_099, cost: 1_291_099 });
  });
});

describe('legsCost: close now combines the orders of a market and side', () => {
  it('walks one order of the combined size, with one fee bound, for a live and a typed order on the same market and side', () => {
    const r = ok(run([buy(), buy({ price: 4100 })]));
    expect(r.orders.map((o) => o.cost)).toEqual([426_900, 437_033]);
    // 200 YES sells 150 at 3800 and 50 at 3500: 745000; one fee bound of 32701 + 200 + 10000 (two separate sales of 100 would bound 2 × 26592).
    expect(r.closeNow).toEqual({ kind: 'value', value: { proceeds: 745_000, feeBound: 42_901, value: 702_099 } });
  });

  it('withholds close now as not-enough-size when the combined size is more than the bids, though each order alone fits', () => {
    const m = market([{ price: 4000, qty: 500 }], [{ price: 3800, qty: 150 }]);
    const r = ok(run([buy(), buy({ price: 4100 })], [['KXSYNV-1', m]]));
    expect(r.cost).toBe(863_933);
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
  });

  it("checks a typed order's book is usable before it walks the bids", () => {
    const m = market([{ price: 4000, qty: 100 }], [{ price: 3800, qty: 50 }], { live: false });
    const r = ok(run([buy({ price: 4100 })], [['KXSYNV-1', m]]));
    expect(r.cost).toBe(437_033);
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'price-unusable' });
  });

  it('withholds close now as price-unusable for a typed-price order on a crossed book, while the cost still shows', () => {
    // asks 4900, bids 5000: the sale's own priceUsable check is the only guard a typed order has.
    const m = market([{ price: 4900, qty: 100 }], [{ price: 5000, qty: 100 }]);
    const r = ok(run([buy({ price: 4100 })], [['KXSYNV-1', m]]));
    expect(r.cost).toBe(437_033);
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'price-unusable' });
  });

  it('withholds close now as price-unusable for a typed-price order on a book with a zero-size bid level, while the cost still shows', () => {
    const m = market([{ price: 4000, qty: 100 }], [{ price: 3800, qty: 0 }, { price: 3500, qty: 300 }]);
    const r = ok(run([buy({ price: 4100 })], [['KXSYNV-1', m]]));
    expect(r.cost).toBe(437_033);
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'price-unusable' });
  });

  it('sells two typed prices on one side as one walk of 200 with one fee bound', () => {
    // bids 120 at 3900 and 200 at 3600: 200 takes 120 at 3900 and 80 at 3600 = 468000 + 288000 = 756000.
    // fee ⌈7 × (120 × 3900 × 6100 + 80 × 3600 × 6400) / 1e6⌉ = ⌈7 × 4.698e9 / 1e6⌉ = 32886, + 200 + 10000 = 43086.
    const m = market([{ price: 4000, qty: 500 }], [{ price: 3900, qty: 120 }, { price: 3600, qty: 200 }]);
    const r = ok(run([buy({ price: 4100 }), buy({ price: 4200 })], [['KXSYNV-1', m]]));
    expect(r.orders.map((o) => [o.typedPrice, o.cost])).toEqual([[4100, 437_033], [4200, 447_152]]);
    expect(r.closeNow).toEqual({ kind: 'value', value: { proceeds: 756_000, feeBound: 43_086, value: 712_914 } });
  });

  it('withholds two typed prices on one side as not-enough-size when the bids are too thin for 200, though each 100 fits', () => {
    const m = market([{ price: 4000, qty: 500 }], [{ price: 3900, qty: 120 }, { price: 3600, qty: 60 }]);
    const r = ok(run([buy({ price: 4100 }), buy({ price: 4200 })], [['KXSYNV-1', m]]));
    expect(r.cost).toBe(884_185);
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
  });

  it('sells a live and a typed NO order on one market as one walk of the NO bids (10000 − each YES ask) for 200', () => {
    // YES asks 100 at 4000 and 200 at 4500 are NO bids 100 at 6000 and 200 at 5500: 200 takes 100 at 6000 and 100 at 5500 = 1150000.
    // fee ⌈7 × (100 × 6000 × 4000 + 100 × 5500 × 4500) / 1e6⌉ = ⌈7 × 4.875e9 / 1e6⌉ = 34125, + 200 + 10000 = 44325.
    const r = ok(run([buy({ side: 'no' }), buy({ side: 'no', price: 6100 })]));
    expect(r.orders.map((o) => [o.side, o.typedPrice, o.cost])).toEqual([['no', null, 646_592], ['no', 6100, 636_753]]);
    expect(r.closeNow).toEqual({ kind: 'value', value: { proceeds: 1_150_000, feeBound: 44_325, value: 1_105_675 } });
  });

  it('withholds close now as input-invalid, without a throw, when the proceeds pass a safe integer', () => {
    // 2.5e12 sold at 3800 is 9.5e15 > 2^53; the typed order itself costs 2.5e14 + a fee bound, and shows.
    const m = market([{ price: 4000, qty: 100 }], [{ price: 3800, qty: 3_000_000_000_000 }]);
    const r = ok(run([buy({ quantity: 2_500_000_000_000, price: 100 })], [['KXSYNV-1', m]]));
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('withholds close now as input-invalid, without a throw, when the fee bound of the sale passes a safe integer', () => {
    // 8e13 at 100 costs 8e15 + a fee bound of 5.6e14: still safe. Selling it at 3800 bounds a fee of 1.3e16.
    const m = market([{ price: 4000, qty: 100 }], [{ price: 3800, qty: 80_000_000_000_000 }]);
    const r = ok(run([buy({ quantity: 80_000_000_000_000, price: 100 })], [['KXSYNV-1', m]]));
    expect(r.closeNow).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });
});

describe('legsCost: the form of each leg, then the rest, naming the leg', () => {
  it.each([[1.5], [0], [-100], [NaN], [Infinity], [2 ** 53]])('a quantity of %s on the second leg is input-invalid, naming leg 1, before a missing market on leg 0', (quantity) => {
    expect(run([buy({ ticker: 'KXSYNV-9' }), buy({ quantity })])).toEqual(refused('input-invalid', 1));
  });

  it.each([[4100.5], [0], [-100], [NaN], [2 ** 53]])('a typed price of %s on the second leg is input-invalid, naming leg 1, before a missing market on leg 0', (price) => {
    expect(run([buy({ ticker: 'KXSYNV-9' }), buy({ price })])).toEqual(refused('input-invalid', 1));
  });

  it('refuses a typed price that is not a whole number as input-invalid even when the tick bands are unknown', () => {
    const m = market([{ price: 4000, qty: 100 }], [], { bands: null });
    expect(run([buy({ price: 4100.5 })], [['KXSYNV-1', m]])).toEqual(refused('input-invalid', 0));
  });

  it('refuses two fractional quantities that add up to a whole one', () => {
    expect(run([buy({ quantity: 50.5 }), buy({ quantity: 49.5 })])).toEqual(refused('input-invalid', 0));
  });

  it('withholds, without a throw, a combined quantity past a safe integer', () => {
    expect(run([buy({ quantity: MAX }), buy({ quantity: 1 })])).toMatchObject({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('names the first leg of the order whose combined quantity is unsafe, when that is not leg 0', () => {
    expect(run([buy({ side: 'no' }), buy({ quantity: MAX }), buy({ quantity: 1 })])).toEqual(refused('input-invalid', 1));
  });

  it('withholds a combined quantity past a safe integer even when another order is a safe one', () => {
    expect(run([buy({ quantity: MAX }), buy({ quantity: MAX }), buy({ side: 'no' })])).toMatchObject({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('withholds an absurd typed quantity as input-invalid, not a throw', () => {
    expect(run([buy({ quantity: MAX, price: 4100 })])).toEqual(refused('input-invalid', 0));
    expect(run([buy({ quantity: 1e300, price: 4100 })])).toEqual(refused('input-invalid', 0));
  });

  it('withholds an absurd live quantity as not-enough-size, not a throw', () => {
    expect(run([buy({ quantity: MAX })])).toEqual(refused('not-enough-size', 0));
  });

  it('names the first leg of the order that fails: leg 1 for a YES order whose legs are 1 and 2', () => {
    // YES asks hold 300; legs 1 and 2 ask for 100 + 300; the NO order of leg 0 is fine.
    expect(run([buy({ side: 'no' }), buy({ quantity: 100 }), buy({ quantity: 300 })])).toEqual(refused('not-enough-size', 1));
  });

  it('names the leg of a typed price off the tick bands, and of one with unknown bands', () => {
    expect(run([buy(), buy({ price: 4150 })])).toEqual(refused('input-invalid', 1));
    expect(run([buy(), buy({ price: 4100 })], [['KXSYNV-1', M2({ bands: null })]])).toEqual(refused('price-unusable', 1));
  });

  it('names the leg of a typed price on a market that is not active', () => {
    expect(run([buy(), buy({ ticker: 'KXSYNV-2', price: 4100 })], [['KXSYNV-1', M2()], ['KXSYNV-2', M2({ status: 'paused' })]])).toEqual(refused('price-unusable', 1));
  });

  it('refuses a typed leg on a paused market, and on a market that pays a fraction or unknown', () => {
    expect(run([buy({ price: 4100 })], [['KXSYNV-1', M2({ status: 'paused' })]])).toEqual(refused('price-unusable', 0));
    expect(run([buy({ price: 4100 })], [['KXSYNV-1', M2({ payout: FRACTION })]])).toEqual(refused('not-one-dollar', 0));
    expect(run([buy({ price: 4100 })], [['KXSYNV-1', M2({ payout: UNKNOWN })]])).toEqual(refused('payout-unknown', 0));
  });

  it('refuses a cost past a safe integer on its own order, naming its leg', () => {
    // 2e12 × 9000 = 1.8e16.
    expect(run([buy(), buy({ quantity: 2_000_000_000_000, price: 9000 })])).toEqual(refused('input-invalid', 1));
  });

  it('refuses a total past a safe integer as input-invalid when each order is safe', () => {
    // 5.1e11 × 9000 = 4.59e15 and 5.1e11 × 8900 = 4.539e15, each with a fee bound of about 3e13: together past 9.007e15.
    const r = run([buy({ quantity: 510_000_000_000, price: 9000 }), buy({ quantity: 510_000_000_000, price: 8900 })]);
    expect(r).toEqual(refused('input-invalid', null));
  });

  it('refuses a typed order whose cost with its fee bound passes a safe integer (its price alone is safe), naming its leg', () => {
    // 1e12 × 9000 = 9e15 is safe; the fee bound of about 6.4e13 takes it past 2^53 - 1 = 9.007e15.
    expect(run([buy(), buy({ quantity: 1_000_000_000_000, price: 9000 })])).toEqual(refused('input-invalid', 1));
  });

  it('checks each order’s combined quantity before the markets exist: a missing market on leg 0 does not hide an unsafe order at leg 1', () => {
    expect(run([buy({ ticker: 'KXSYNV-9' }), buy({ quantity: MAX }), buy({ quantity: 1 })])).toEqual(refused('input-invalid', 1));
  });

  it('checks each order’s combined quantity before the $1 test', () => {
    expect(run([buy({ quantity: MAX }), buy({ quantity: 1 })], [['KXSYNV-1', M2({ payout: FRACTION })]])).toEqual(refused('input-invalid', 0));
  });
});

describe('legsCost: a fee bound that throws is input-invalid, naming the order', () => {
  // A multiplier of 1000 makes the fee bound of 1e11 at 4000 about 1.7e16 > 2^53, so `feeBound` throws, while the price (4e14) is safe.
  const BIG_FEE: Valued<Fee> = { kind: 'value', value: { ...(FEE as { value: Fee }).value, multiplier: { units: 1000n, scale: 0 } } };
  const deep = market([{ price: 4000, qty: 100_000_000_000 }], [{ price: 3800, qty: 150 }]);
  const markets: Array<[string, LegMarket]> = [['KXSYNV-1', deep], ['KXSYNV-2', M1()]];

  it('withholds a live order whose fee bound throws as input-invalid, naming its leg (leg 1, not leg 0 or none)', () => {
    expect(run([buy({ ticker: 'KXSYNV-2' }), buy({ quantity: 100_000_000_000 })], markets, BIG_FEE)).toEqual(refused('input-invalid', 1));
  });

  it('withholds a typed order whose fee bound throws as input-invalid, naming its leg (leg 1, not leg 0 or none)', () => {
    expect(run([buy({ ticker: 'KXSYNV-2' }), buy({ quantity: 100_000_000_000, price: 4000 })], markets, BIG_FEE)).toEqual(refused('input-invalid', 1));
  });
});

describe('legsCost: the $1 test over every market, and the leg it names', () => {
  const three = (a: LegMarket, b: LegMarket, c: LegMarket): Array<[string, LegMarket]> => [['KXSYNV-1', a], ['KXSYNV-2', b], ['KXSYNV-3', c]];
  const legs3 = [buy(), buy({ ticker: 'KXSYNV-2' }), buy({ ticker: 'KXSYNV-3' })];

  it('sees a market that pays a fraction in the middle of three, not only the first or the last', () => {
    expect(run(legs3, three(M2(), M2({ payout: FRACTION }), M2()))).toEqual(refused('not-one-dollar', 1));
  });

  it('sees a market that pays a fraction as the third of three, not only the first two', () => {
    expect(run(legs3, three(M2(), M2(), M2({ payout: FRACTION })))).toEqual(refused('not-one-dollar', 2));
  });

  it('names the first leg whose market gives the reason when two do', () => {
    expect(run(legs3, three(M2({ payout: FRACTION }), M2(), M2({ payout: FRACTION })))).toEqual(refused('not-one-dollar', 0));
  });
});

describe('legsCost: the leg of a live order on a book that is not usable', () => {
  it('names leg 1 for a live order on a book that is not live, after a fine leg 0', () => {
    expect(run([buy(), buy({ ticker: 'KXSYNV-2' })], [['KXSYNV-1', M2()], ['KXSYNV-2', M2({ live: false })]])).toEqual(refused('price-unusable', 1));
  });
});

describe('legsCost: close now sells the market of the group, not another', () => {
  it('sells a leg on the second market at that market’s bids: 100 at 3600 is 360000, fee 16128 + 100 + 10000', () => {
    const m2 = market([{ price: 4000, qty: 100 }], [{ price: 3600, qty: 100 }]);
    const r = ok(run([buy({ ticker: 'KXSYNV-2' })], [['KXSYNV-1', M1()], ['KXSYNV-2', m2]]));
    expect(r.closeNow).toEqual({ kind: 'value', value: { proceeds: 360_000, feeBound: 26_228, value: 333_772 } });
  });
});

describe('legsCost: typed prices on the NO side are checked in YES terms (10000 minus p)', () => {
  it('accepts a typed NO price of 9900, whose YES price is 100 (9900 minus 9900 would be 0, off the bands)', () => {
    const r = ok(run([buy({ side: 'no', price: 9900 })]));
    expect(r.orders[0]).toMatchObject({ side: 'no', typedPrice: 9900, price: 990_000 });
  });
});

describe('legsCost: typed prices on the NO side are checked in YES terms (10000 minus p)', () => {
  const lowBands = M2({ bands: [{ start: 100, end: 5000, step: 100 }] });
  const only = (legs: Leg[]) => run(legs, [['KXSYNV-1', lowBands]]);

  it('refuses a NO price whose YES price is off the bands, though the NO price itself is in them', () => {
    expect(only([buy({ side: 'no', price: 4100 })])).toEqual(refused('input-invalid', 0)); // YES 5900
  });

  it('accepts a NO price whose YES price is on the bands, though the NO price itself is past them', () => {
    // NO 5100 is YES 4900. 510000 + (⌈7 × 100 × 5100 × 4900 / 1e6⌉ = 17493, + 100 + 10000) = 537593.
    const r = ok(only([buy({ side: 'no', price: 5100 })]));
    expect(r.orders[0]).toMatchObject({ side: 'no', typedPrice: 5100, price: 510_000, feeBound: 27_593, cost: 537_593 });
    // closes at 10000 minus the YES ask: 100 at 6000, fee 16800 + 100 + 10000.
    expect(r.closeNow).toEqual({ kind: 'value', value: { proceeds: 600_000, feeBound: 26_900, value: 573_100 } });
  });

  it('checks a YES price as it stands', () => {
    expect(only([buy({ price: 5100 })])).toEqual(refused('input-invalid', 0));
    expect(ok(only([buy({ price: 4100 })])).cost).toBe(437_033);
  });
});

describe('legsCost: the order of the gates', () => {
  const two = (a: LegMarket, b: LegMarket): Array<[string, LegMarket]> => [['KXSYNV-1', a], ['KXSYNV-2', b]];
  const legs2 = [buy(), buy({ ticker: 'KXSYNV-2' })];

  it('finds a missing market before the $1 test', () => {
    expect(run([buy(), buy({ ticker: 'KXSYNV-9' })], [['KXSYNV-1', M2({ payout: FRACTION })]])).toEqual(refused('input-invalid', 1));
  });

  it('gives not-one-dollar before payout-unknown across two markets, naming the leg of the market that gives it', () => {
    expect(run(legs2, two(M2({ payout: UNKNOWN }), M2({ payout: FRACTION })))).toEqual(refused('not-one-dollar', 1));
  });

  it("names the leg of the market whose payout can't be read", () => {
    expect(run(legs2, two(M2(), M2({ payout: UNKNOWN })))).toEqual(refused('payout-unknown', 1));
  });

  it('does the $1 test before not-enough-size, over every leg', () => {
    expect(run([buy({ quantity: 99_999 }), buy({ ticker: 'KXSYNV-2' })], two(M2(), M2({ payout: FRACTION })))).toEqual(refused('not-one-dollar', 1));
  });

  it('checks the payout before the fee, naming no leg for the fee alone', () => {
    expect(run([buy()], [['KXSYNV-1', M2({ payout: FRACTION })]], FEE_UNKNOWN)).toEqual(refused('not-one-dollar', 0));
    expect(run([buy()], undefined, FEE_UNKNOWN)).toEqual(refused('fee-unknown', null));
  });

  it('checks the fee before the status, and the payout before the status', () => {
    const paused = [['KXSYNV-1', M2({ status: 'paused' })]] as Array<[string, LegMarket]>;
    expect(run([buy()], paused, FEE_UNKNOWN)).toEqual(refused('fee-unknown', null));
    expect(run([buy(), buy({ ticker: 'KXSYNV-2' })], two(M2({ status: 'paused' }), M2({ payout: FRACTION })))).toEqual(refused('not-one-dollar', 1));
    expect(run([buy({ price: 4100 })], [['KXSYNV-1', M2({ status: 'paused', payout: UNKNOWN })]])).toEqual(refused('payout-unknown', 0));
  });

  it('goes through the orders in order: the first failing one is named', () => {
    expect(run([buy({ quantity: 99_999 }), buy({ ticker: 'KXSYNV-2' })], two(M2(), M2({ status: 'paused' })))).toEqual(refused('not-enough-size', 0));
    expect(run([buy({ ticker: 'KXSYNV-2' }), buy({ quantity: 99_999 })], two(M2(), M2({ status: 'paused' })))).toEqual(refused('price-unusable', 0));
  });

  it("checks a live order's book is usable before it walks it: a thin book that is not live is price-unusable", () => {
    expect(run([buy({ quantity: 500 })], [['KXSYNV-1', market([{ price: 4000, qty: 100 }], [], { live: false })]])).toEqual(refused('price-unusable', 0));
    expect(run([buy({ quantity: 500 })], [['KXSYNV-1', market([{ price: 4900, qty: 100 }], [{ price: 5000, qty: 100 }])]])).toEqual(refused('price-unusable', 0));
  });
});

describe('sideBids', () => {
  const book = { live: true, bids: [{ price: 3500, qty: 300 }, { price: 3800, qty: 150 }], asks: [{ price: 4500, qty: 200 }, { price: 4000, qty: 100 }] };
  it('gives YES the YES bids, highest first', () => {
    expect(sideBids(book, 'yes')).toEqual([{ price: 3800, qty: 150 }, { price: 3500, qty: 300 }]);
  });
  it('gives NO 10000 − each YES ask, highest first, in the same sizes', () => {
    expect(sideBids(book, 'no')).toEqual([{ price: 6000, qty: 100 }, { price: 5500, qty: 200 }]);
  });
});
