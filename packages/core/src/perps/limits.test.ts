import { describe, expect, it } from 'vitest';
import type { PerpFill, PerpFundingPayment } from '../kalshi/margin-account';
import {
  closeLimitPrice,
  dayLoss,
  feeOf,
  judgeEntry,
  MAX_DAY_LOSS,
  MAX_MARGIN_BALANCE,
  notionalOf,
  rateOf,
  type PerpEntryIntent,
  type PerpEntryReads,
} from './limits';

// Today's KXBTCPERP, near enough: $6.0413 mark, $6.0416 bid, $6.0420 ask, a $0.0001 tick, whole contracts, 1 at least.
const MARKET = { ticker: 'KXBTCPERP', active: true, tickSize: 100, minimumQuantity: 100, fractional: false, markPrice: 6_041_300, bestBid: 6_041_600, bestAsk: 6_042_000 };
const READS: PerpEntryReads = { market: MARKET, positions: [], resting: [], takerRate: '0.0012', dayLoss: 0, settledFunds: 50_000_000 };
/** 3 contracts long, taken at the ask, the stop-loss at $5.90. */
const ENTRY: PerpEntryIntent = { ticker: 'KXBTCPERP', side: 'bid', count: 300, price: 6_042_000, take: true, stop: { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: null } };
const judge = (intent: Partial<PerpEntryIntent> = {}, reads: Partial<PerpEntryReads> = {}) => judgeEntry({ ...ENTRY, ...intent }, { ...READS, ...reads });
const refused = (intent: Partial<PerpEntryIntent> = {}, reads: Partial<PerpEntryReads> = {}) => {
  const v = judge(intent, reads);
  return v.ok ? 'passed' : v.refused;
};

describe('the arithmetic', () => {
  it('a notional is price times count, rounded up; a fee rounds up to the cent, order by order, and a rebate counts as no fee', () => {
    expect(notionalOf(6_042_000, 300)).toBe(18_126_000);
    expect(notionalOf(3, 1)).toBe(1);
    // $0.0217512 is $0.03.
    expect(feeOf(18_126_000, rateOf('0.0012')!)).toBe(30_000);
    expect(feeOf(8_333_333, rateOf('0.0012')!)).toBe(10_000);
    expect(feeOf(8_333_334, rateOf('0.0012')!)).toBe(20_000);
    expect(feeOf(18_126_000, rateOf('-0.0001')!)).toBe(0);
    expect(feeOf(18_126_000, rateOf('0')!)).toBe(0);
  });
  it('reads a fee rate only as exact decimal text', () => {
    expect(rateOf('0.0012')).toEqual({ num: 12n, den: 10_000n });
    for (const bad of [undefined, '', 'x', '1e-3', '.5', '0.0000000000001']) expect(rateOf(bad)).toBeNull();
  });
});

describe('an entry within every limit', () => {
  it('passes, with its notional and its loss to the stop: each part to the stop, the entry fee and the stop exit fee', () => {
    // 3 × ($6.0420 − $5.90) = $0.426; the entry's fee on $18.126 at 0.12%, $0.03 to the cent; the exit's on $17.70, $0.03.
    expect(judge()).toEqual({ ok: true, notional: 18_126_000, lossToStop: 426_000 + 30_000 + 30_000 });
  });
  it('a short mirrors it: the stop above, the loss from the price up to it', () => {
    const v = judge({ side: 'ask', price: 6_041_600, stop: { kind: 'bracket', stopLossPrice: 6_200_000, takeProfitPrice: 5_800_000 } });
    expect(v).toEqual({ ok: true, notional: notionalOf(6_041_600, 300), lossToStop: notionalOf(158_400, 300) + feeOf(notionalOf(6_041_600, 300), rateOf('0.0012')!) + feeOf(notionalOf(6_200_000, 300), rateOf('0.0012')!) });
  });
});

describe('the notional (decision 35: the whole position after the order, at the higher of its price and the mark)', () => {
  it('is at most $150 exactly', () => {
    // 5 resting at $7.50, and 15 more: 20 × $7.50 = $150.00; a tick more is $150.002.
    const market = { ...MARKET, markPrice: 7_400_000, bestBid: 7_590_000, bestAsk: 7_600_000 };
    const resting = [{ ticker: 'KXBTCPERP', side: 'bid' as const, price: 7_500_000, remaining: 500 }];
    const stop = { kind: 'bracket' as const, stopLossPrice: 7_390_000, takeProfitPrice: null };
    expect(judge({ count: 1500, price: 7_500_000, take: false, stop }, { market, resting })).toMatchObject({ ok: true, notional: 150_000_000 });
    expect(refused({ count: 1500, price: 7_500_100, take: false, stop }, { market, resting })).toBe('over-notional');
  });
  it('counts a short take at the best bid when that is higher than its price and the mark (decision 42)', () => {
    // 25 contracts sold from $5.999, the mark $5.999: $149.975 at either, but the bids start at $6.001, $150.025.
    const market = { ...MARKET, markPrice: 5_999_000, bestBid: 6_001_000, bestAsk: 6_001_500 };
    const short = { side: 'ask' as const, count: 2500, price: 5_999_000, stop: { kind: 'bracket' as const, stopLossPrice: 6_100_000, takeProfitPrice: null } };
    expect(refused(short, { market })).toBe('over-notional');
    expect(refused({ ...short, count: 2400 }, { market })).toBe('passed');
  });
  it('24 contracts pass and 25 are over $150', () => {
    const near = { kind: 'bracket' as const, stopLossPrice: 6_000_000, takeProfitPrice: null };
    expect(refused({ count: 2400, stop: near })).toBe('passed');
    expect(refused({ count: 2500, stop: near })).toBe('over-notional');
  });
  it('counts the position and the same side resting entries, at the mark when it is higher than the price', () => {
    const near = { kind: 'bracket' as const, stopLossPrice: 5_990_000, takeProfitPrice: null };
    const held = { positions: [{ ticker: 'KXBTCPERP', position: 2000, entryPrice: 6_000_000, fees: 0 }], resting: [{ ticker: 'KXBTCPERP', side: 'bid' as const, price: 5_995_000, remaining: 300 }] };
    expect(refused({ stop: near, take: false, price: 6_000_000 }, held)).toBe('over-notional');
    // At the mark ($6.0413), 24.83 contracts would be $150: 24 resting below it pass, though they are priced at $6.00.
    expect(judge({ count: 2400, price: 6_000_000, take: false, stop: { kind: 'bracket', stopLossPrice: 5_990_000, takeProfitPrice: null } })).toMatchObject({ ok: true, notional: notionalOf(6_041_300, 2400) });
  });
});

describe('the loss to the stop (decision 35)', () => {
  it('is at most $10 exactly, fees included', () => {
    const free = { takerRate: '0' };
    expect(refused({ count: 1000, stop: { kind: 'bracket', stopLossPrice: 5_042_000, takeProfitPrice: null } }, free)).toBe('passed');
    expect(refused({ count: 1000, stop: { kind: 'bracket', stopLossPrice: 5_041_900, takeProfitPrice: null } }, free)).toBe('over-loss-to-stop');
    // The fees alone take a stop just inside $10 over it.
    expect(refused({ count: 1000, stop: { kind: 'bracket', stopLossPrice: 5_042_000, takeProfitPrice: null } })).toBe('over-loss-to-stop');
  });
  it("counts the position from its entry price with its fees so far, and never lets one part's gain offset another's loss", () => {
    const stop = { kind: 'bracket' as const, stopLossPrice: 5_900_000, takeProfitPrice: null };
    const held = (entryPrice: number, fees: number) => ({ positions: [{ ticker: 'KXBTCPERP', position: 100, entryPrice, fees }] });
    const base = judge({ stop });
    const withPosition = judge({ stop }, held(6_100_000, 7_000));
    expect(base.ok && withPosition.ok).toBe(true);
    if (!base.ok || !withPosition.ok) return;
    // One more contract from $6.10 to $5.90, its $0.007 of fees, and the bigger exit.
    expect(withPosition.lossToStop - base.lossToStop).toBe(200_000 + 7_000 + (feeOf(notionalOf(5_900_000, 400), rateOf('0.0012')!) - feeOf(notionalOf(5_900_000, 300), rateOf('0.0012')!)));
    // A contract held below the stop gains to it, and that gain is not taken off.
    const below = judge({ stop }, held(5_800_000, 0));
    expect(below.ok && below.lossToStop).toBe(base.ok && base.lossToStop + (feeOf(notionalOf(5_900_000, 400), rateOf('0.0012')!) - feeOf(notionalOf(5_900_000, 300), rateOf('0.0012')!)));
    // A position's fees below 0 (a rebate) take nothing off.
    const rebated = judge({ stop }, held(5_800_000, -50_000));
    expect(rebated.ok && rebated.lossToStop).toBe(below.ok && below.lossToStop);
  });
  it("a trailing stop's loss is its trail plus how far the price is beyond the mark, by amount or by basis points", () => {
    const rate = rateOf('0.0012')!;
    const byAmount = judge({ stop: { kind: 'trailing', trailAmount: 50_000 } });
    // $0.05 trail + $0.0007 above the mark, on 3 contracts; the entry's fee; the exit's at no more than the price.
    expect(byAmount).toEqual({ ok: true, notional: 18_126_000, lossToStop: notionalOf(50_700, 300) + feeOf(18_126_000, rate) + feeOf(18_126_000, rate) });
    const byBps = judge({ stop: { kind: 'trailing', trailBps: 50 } });
    expect(byBps).toEqual({ ok: true, notional: 18_126_000, lossToStop: notionalOf(30_210 + 700, 300) + feeOf(18_126_000, rate) + feeOf(18_126_000, rate) });
    // A short's exit can be as high as the price plus its trail: 15 contracts at $6.5416 pay $0.12 to exit, at $6.0416 $0.11.
    const short = judge({ side: 'ask', price: 6_041_600, count: 1500, stop: { kind: 'trailing', trailAmount: 500_000 } });
    expect(feeOf(notionalOf(6_541_600, 1500), rate)).toBe(120_000);
    expect(short.ok && short.lossToStop).toBe(notionalOf(500_000, 1500) + feeOf(notionalOf(6_041_600, 1500), rate) + 120_000);
  });
});

describe('the day, the balance and the account (decision 35)', () => {
  it('no entry once the day is $20 down; the day is fills less fees, plus funding, in the local day only', () => {
    expect(refused({}, { dayLoss: MAX_DAY_LOSS - 1 })).toBe('passed');
    expect(refused({}, { dayLoss: MAX_DAY_LOSS })).toBe('day-loss-reached');
    const fill = (createdMs: number, fees: number, realizedPnl: number) => ({ createdMs, fees, realizedPnl }) as PerpFill;
    const pay = (fundingMs: number, amount: number) => ({ fundingMs, amount }) as PerpFundingPayment;
    const day = [1_000, 2_000] as const;
    expect(dayLoss([fill(1_000, 10, -500), fill(1_999, -3, 200), fill(999, 1_000_000, 0), fill(2_000, 1_000_000, 0)], [pay(1_500, -40), pay(1_600, 15), pay(2_000, -1_000_000)], ...day)).toBe(10 + 500 - 3 - 200 + 40 - 15);
  });
  it('no entry while the settled margin funds are over $100, or unreadable', () => {
    expect(refused({}, { settledFunds: MAX_MARGIN_BALANCE })).toBe('passed');
    expect(refused({}, { settledFunds: MAX_MARGIN_BALANCE + 1 })).toBe('over-margin-balance');
    expect(refused({}, { settledFunds: null })).toBe('balance-unreadable');
  });
  it('never-flip and one position: no entry against the market, nor while another perps market holds a position or a resting order', () => {
    expect(refused({}, { positions: [{ ticker: 'KXBTCPERP', position: -100, entryPrice: 6_000_000, fees: 0 }] })).toBe('opposite-position');
    expect(refused({}, { resting: [{ ticker: 'KXBTCPERP', side: 'ask', price: 6_100_000, remaining: 100 }] })).toBe('opposite-position');
    expect(refused({}, { positions: [{ ticker: 'KXETHPERP', position: 100, entryPrice: 1_700_000, fees: 0 }] })).toBe('another-market-open');
    expect(refused({}, { positions: [{ ticker: 'KXSOLPERP', position: -100, entryPrice: 1_000_000, fees: 0 }] })).toBe('another-market-open');
    expect(refused({}, { resting: [{ ticker: 'KXETHPERP', side: 'bid', price: 1_600_000, remaining: 100 }] })).toBe('another-market-open');
    // A position of 0 holds nothing.
    expect(refused({}, { positions: [{ ticker: 'KXETHPERP', position: 0, entryPrice: 0, fees: 0 }] })).toBe('passed');
  });
  it('at most 2 resting perps orders, a resting entry counted; a take rests nothing', () => {
    const two = { resting: [1, 2].map(() => ({ ticker: 'KXBTCPERP', side: 'bid' as const, price: 5_990_000, remaining: 100 })) };
    const resting = { take: false, price: 6_000_000, stop: { kind: 'bracket' as const, stopLossPrice: 5_950_000, takeProfitPrice: null } };
    expect(refused(resting, { resting: two.resting.slice(1) })).toBe('passed');
    expect(refused(resting, two)).toBe('too-many-resting');
    expect(refused({ stop: { kind: 'bracket', stopLossPrice: 5_950_000, takeProfitPrice: null } }, two)).toBe('passed');
  });
});

describe('the book (decision 36)', () => {
  it("a take's limit is at most 0.2% through the best opposite price, on the tick grid", () => {
    // $6.0420 × 1.002 = $6.054084: $6.0540 is the last tick within it.
    expect(refused({ price: 6_054_000 })).toBe('passed');
    expect(refused({ price: 6_054_100 })).toBe('over-slippage');
    // A short's: $6.0416 × 0.998 = $6.0295168, up to $6.0296.
    const short = { side: 'ask' as const, stop: { kind: 'bracket' as const, stopLossPrice: 6_200_000, takeProfitPrice: null } };
    expect(refused({ ...short, price: 6_029_600 })).toBe('passed');
    expect(refused({ ...short, price: 6_029_500 })).toBe('over-slippage');
    expect(refused({}, { market: { ...MARKET, bestAsk: null } })).toBe('nothing-to-fill');
    expect(refused({ ...short, price: 6_041_600 }, { market: { ...MARKET, bestBid: null } })).toBe('nothing-to-fill');
  });
  it('a resting entry that would cross the book is refused', () => {
    expect(refused({ take: false, price: 6_042_000 })).toBe('would-cross');
    expect(refused({ take: false, price: 6_041_900 })).toBe('passed');
    expect(refused({ take: false, price: 6_041_900 }, { market: { ...MARKET, bestAsk: null } })).toBe('passed');
    // A short resting at or under the best bid would sell at once.
    const short = { side: 'ask' as const, take: false, stop: { kind: 'bracket' as const, stopLossPrice: 6_200_000, takeProfitPrice: null } };
    expect(refused({ ...short, price: 6_041_600 })).toBe('would-cross');
    expect(refused({ ...short, price: 6_041_700 })).toBe('passed');
  });
});

describe("the intent and the market's own rules", () => {
  it("a bracket's stop is beyond the mark too: one the mark has crossed would fire as soon as it is set", () => {
    // A long taken at $6.0540 (inside 0.2%) with its stop at $6.05: below the price, but the mark ($6.0413) is already through it.
    expect(refused({ price: 6_054_000, stop: { kind: 'bracket', stopLossPrice: 6_050_000, takeProfitPrice: null } })).toBe('stop-wrong-side');
    expect(refused({ price: 6_054_000, stop: { kind: 'bracket', stopLossPrice: 6_041_200, takeProfitPrice: null } })).toBe('passed');
    // A short resting at $6.10 with its stop at $6.05: above the mark, but at or below its own price.
    const short = { side: 'ask' as const, take: false, price: 6_100_000 };
    expect(refused({ ...short, stop: { kind: 'bracket', stopLossPrice: 6_100_000, takeProfitPrice: null } })).toBe('stop-wrong-side');
    expect(refused({ ...short, stop: { kind: 'bracket', stopLossPrice: 6_100_100, takeProfitPrice: 6_200_000 } })).toBe('take-profit-wrong-side');
    expect(refused({ ...short, stop: { kind: 'bracket', stopLossPrice: 6_100_100, takeProfitPrice: 6_000_000 } })).toBe('passed');
    // A short's stop above its own price but at or below the mark.
    expect(refused({ side: 'ask', take: false, price: 6_042_000, stop: { kind: 'bracket', stopLossPrice: 6_044_000, takeProfitPrice: null } }, { market: { ...MARKET, markPrice: 6_045_000 } })).toBe('stop-wrong-side');
    expect(refused({ side: 'ask', take: false, price: 6_042_000, stop: { kind: 'bracket', stopLossPrice: 6_045_100, takeProfitPrice: null } }, { market: { ...MARKET, markPrice: 6_045_000 } })).toBe('passed');
  });
  it('refuses another market, an inactive one, a price or stop off the tick grid, a count Kalshi refuses, and a stop on the wrong side', () => {
    expect(refused({ ticker: 'KXSOLPERP' }, { market: { ...MARKET, ticker: 'KXSOLPERP' } })).toBe('not-a-perps-market');
    expect(refused({ ticker: 'KXETHPERP' })).toBe('not-a-perps-market');
    expect(refused({}, { market: { ...MARKET, active: false } })).toBe('market-not-active');
    expect(refused({ price: 6_042_050 })).toBe('off-tick');
    expect(refused({ stop: { kind: 'bracket', stopLossPrice: 5_900_050, takeProfitPrice: null } })).toBe('off-tick');
    expect(refused({ stop: { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: 6_200_050 } })).toBe('off-tick');
    expect(refused({ stop: { kind: 'trailing', trailAmount: 50_050 } })).toBe('off-tick');
    expect(refused({ count: 50 })).toBe('below-minimum');
    expect(refused({ count: 150 })).toBe('fractional-count');
    expect(refused({ stop: { kind: 'bracket', stopLossPrice: 6_042_000, takeProfitPrice: null } })).toBe('stop-wrong-side');
    expect(refused({ stop: { kind: 'bracket', stopLossPrice: 5_900_000, takeProfitPrice: 6_000_000 } })).toBe('take-profit-wrong-side');
    expect(refused({ stop: { kind: 'trailing', trailAmount: 6_041_300 } })).toBe('stop-wrong-side');
  });
  it('refuses an intent it cannot read, and a market with no fee rate', () => {
    for (const bad of [{ side: 'buy' }, { count: 0 }, { price: 1.5 }, { take: 'yes' }, { stop: null }, { stop: { kind: 'stop' } }, { stop: { kind: 'trailing' } }, { stop: { kind: 'trailing', trailAmount: 100, trailBps: 5 } }, { stop: { kind: 'trailing', trailBps: 10_000 } }]) {
      expect(refused(bad as Partial<PerpEntryIntent>)).toBe('bad-intent');
    }
    expect(refused({}, { takerRate: undefined })).toBe('no-fee-rate');
  });
  it('names the first limit broken, in its order: the day before the order\'s own limits', () => {
    expect(refused({ count: 2500, stop: { kind: 'bracket', stopLossPrice: 6_000_000, takeProfitPrice: null } }, { dayLoss: MAX_DAY_LOSS })).toBe('day-loss-reached');
  });
  it('refuses reads it cannot judge from rather than drop a number out of a sum', () => {
    const bad: Partial<PerpEntryReads>[] = [
      { market: { ...MARKET, markPrice: 0 } },
      { market: { ...MARKET, markPrice: Number.NaN } },
      { market: { ...MARKET, tickSize: 0 } },
      { market: { ...MARKET, bestAsk: -1 } },
      { positions: [{ ticker: 'KXBTCPERP', position: 1.5, entryPrice: 6_000_000, fees: 0 }] },
      { positions: [{ ticker: 'KXBTCPERP', position: 100, entryPrice: Number.NaN, fees: 0 }] },
      { resting: [{ ticker: 'KXBTCPERP', side: 'bid', price: 6_000_000, remaining: -100 }] },
      { resting: [{ ticker: 'KXBTCPERP', side: 'bid', price: 6_000_000, remaining: Number.NaN }] },
      { dayLoss: Number.NaN },
      { settledFunds: Number.NaN },
    ];
    for (const reads of bad) expect(refused({}, reads)).toBe('bad-reads');
  });
});

describe("a close's limit (decision 37)", () => {
  it('is up to 1% through the best opposite price, on the tick grid on the near side; none on an empty side', () => {
    // Closing a long sells: $6.0416 × 0.99 = $5.981184, up to $5.9812. Closing a short buys: $6.0420 × 1.01 = $6.10242, up to $6.1024.
    expect(closeLimitPrice('ask', MARKET)).toBe(5_981_200);
    expect(closeLimitPrice('bid', MARKET)).toBe(6_102_400);
    expect(closeLimitPrice('ask', { ...MARKET, bestBid: null })).toBeNull();
  });
});
