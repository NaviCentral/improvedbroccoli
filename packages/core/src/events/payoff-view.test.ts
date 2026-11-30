import type { PayoffLeg, PayoffPresetSpec } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { Level } from '../live/order-book';
import { CENT_GRID } from '../pricing/fees';
import type { FairProbabilities } from '../pricing/fair';
import { legsCost } from '../pricing/legs';
import { thresholdView, type Distribution } from '../pricing/threshold';
import type { PayoutResult, ProofResult, Valued } from '../pricing/types';
import type { PayoffContext } from './event-rows';
import { buildPayoffView } from './payoff-view';
import { B71, BANDS, BRACKETS, DAY, FEE, NOW, PAYS, PROVEN, ROWS, T71, T72, bracketFair, keysOf, quoteAt, type Strike } from '../pricing/pricing-test-support';
import { buildPresets } from './payoff-presets';

// `buildPresets` is the real one, except in the one test that makes it throw.
vi.mock('./payoff-presets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./payoff-presets')>();
  return { ...actual, buildPresets: vi.fn(actual.buildPresets) };
});

// Every value is invented. Prices in $0.0001, quantities in 0.01 contracts, money in $0.000001. With a fee multiplier of
// 1 and the cent grid, an order's fee bound is ⌈7 × Σ c × p × (10000 − p) / 10⁶⌉ + Σ c + 10000, and one winning 0.01 contract pays 10000.


type CtxMarket = PayoffContext['markets'] extends ReadonlyMap<string, infer M> ? M : never;

function ctxMarket(s: Strike, asks: Level[], bids: Level[], closeDays = 10): CtxMarket {
  return {
    ...s,
    customStrike: null,
    unreadable: [],
    payout: PAYS,
    status: 'active',
    book: { live: true, bids, asks },
    priceBands: BANDS,
    closeTs: NOW + closeDays * DAY,
    label: `Label ${s.ticker}`,
  };
}

const yes = (ticker: string, quantity = 100, price: number | null = null): PayoffLeg => ({ ticker, side: 'yes', quantity, price });
const no = (ticker: string, quantity = 100, price: number | null = null): PayoffLeg => ({ ticker, side: 'no', quantity, price });

function figuresOf(view: ReturnType<typeof buildPayoffView>) {
  if (view.figures.kind !== 'value') throw new Error(`withheld: ${view.figures.reason}`);
  return view.figures.value;
}

// ---- A proven 3-bracket event -----------------------------------------------------------------------------------------


function bracketMarkets(closeDays: { t71?: number; b71?: number; t72?: number } = {}): Map<string, CtxMarket> {
  return new Map([
    [T71.ticker, ctxMarket(T71, [{ price: 4000, qty: 100 }], [{ price: 3800, qty: 150 }], closeDays.t71)],
    [B71.ticker, ctxMarket(B71, [{ price: 4500, qty: 200 }], [{ price: 3800, qty: 150 }], closeDays.b71)],
    [T72.ticker, ctxMarket(T72, [{ price: 3200, qty: 200 }], [{ price: 3000, qty: 200 }], closeDays.t72)],
  ]);
}


function bracketContext(over: Partial<PayoffContext> = {}, closeDays: Parameters<typeof bracketMarkets>[0] = {}): PayoffContext {
  return {
    eventTicker: 'KXSYNB',
    mutuallyExclusive: true,
    proof: PROVEN,
    markets: bracketMarkets(closeDays),
    order: BRACKETS.map((s) => s.ticker),
    fee: FEE,
    fair: bracketFair(),
    distribution: null,
    owner: new Map([[T71.ticker, 300], [B71.ticker, 400], [T72.ticker, 300]]),
    ownerState: 'ready',
    holdsAny: null,
    now: NOW,
    ...over,
  };
}

type EventState = 'reading' | 'ready' | 'failed' | 'not-found';
const build = (context: PayoffContext | null, legs: PayoffLeg[], over: { interestRate?: number; settingsRead?: boolean; eventState?: EventState; presets?: PayoffPresetSpec[] } = {}) =>
  buildPayoffView({ eventTicker: 'KXSYNB', eventState: over.eventState ?? 'ready', context, legs, presets: over.presets ?? [], interestRate: over.interestRate ?? 0.035, settingsRead: over.settingsRead ?? true });

describe('buildPayoffView: the preset cards are withheld before they are built', () => {
  const specs: PayoffPresetSpec[] = [{ kind: 'above', from: null, to: null, quantity: 100 }];
  const notProven: ProofResult = { kind: 'not-proven', reason: 'skipped-markets' };

  it('has no cards when there are no specs', () => {
    expect(build(bracketContext(), []).presets).toBeNull();
    expect(build(null, []).presets).toBeNull();
    expect(build(bracketContext(), [], { eventState: 'not-found' }).presets).toBeNull();
  });

  it('withholds the cards as event-not-found, even with a context that is fresh', () => {
    expect(build(bracketContext(), [], { eventState: 'not-found', presets: specs }).presets).toEqual({ kind: 'withheld', reason: 'event-not-found' });
  });

  it('withholds the cards as no-fresh-event-read when there is no context', () => {
    expect(build(null, [], { presets: specs }).presets).toEqual({ kind: 'withheld', reason: 'no-fresh-event-read' });
  });

  it("gives the event's own unsupported reason, with specs and no legs", () => {
    const context = bracketContext({ proof: notProven, mutuallyExclusive: true, fair: null });
    const view = build(context, [], { presets: specs });
    expect(view.kind).toBeNull();
    expect(view.presets).toEqual({ kind: 'withheld', reason: 'skipped-markets' });
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'skipped-markets' });
  });

  it('withholds only the cards as input-invalid when building them throws, and still builds the figures', () => {
    vi.mocked(buildPresets).mockImplementationOnce(() => {
      throw new Error('synthetic fault');
    });
    const view = build(bracketContext(), [yes(B71.ticker)], { presets: specs });
    expect(view.presets).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(view.figures.kind).toBe('value');
    expect(view.kind).toBe('bracket');
  });
});

describe('buildPayoffView: no figures', () => {
  it('withholds as no-legs when there are no legs on a covered event', () => {
    const view = build(bracketContext(), []);
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'no-legs' });
    expect(view.kind).toBe('bracket');
    expect(view.refusedLeg).toBeNull();
  });

  it('withholds as no-fresh-event-read, not no-legs, when there are no legs and no context', () => {
    expect(build(null, []).figures).toEqual({ kind: 'withheld', reason: 'no-fresh-event-read' });
  });

  it('gives the proof own reason, not no-legs, for an event of no kind with no legs, and still sends its markets', () => {
    const notProven: ProofResult = { kind: 'not-proven', reason: 'skipped-markets' };
    const context = bracketContext({ proof: notProven, mutuallyExclusive: true, fair: null });
    const view = build(context, []);
    expect(view.kind).toBeNull();
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'skipped-markets' });
    expect(view.refusedLeg).toBeNull();
    expect(view.markets.map((m) => m.ticker)).toEqual(BRACKETS.map((s) => s.ticker));
    expect(view.markets.length).toBeGreaterThan(0);
    expect(view.legs).toEqual([]);
  });

  it('withholds as no-fresh-event-read when the context is null', () => {
    const view = build(null, [yes(T71.ticker)]);
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'no-fresh-event-read' });
    expect(view.kind).toBeNull();
    expect(view.holdsAny).toBeNull();
    expect(view.legs).toEqual([yes(T71.ticker)]);
    expect(view.eventTicker).toBe('KXSYNB');
  });

  it('carries the proof own reason, with a null kind, for an event that is neither proven nor a ladder', () => {
    const notProven: ProofResult = { kind: 'not-proven', reason: 'skipped-markets' };
    const view = build(bracketContext({ proof: notProven, mutuallyExclusive: true, fair: null }), [yes(T71.ticker)]);
    expect(view.kind).toBeNull();
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'skipped-markets' });
    expect(view.refusedLeg).toBeNull();
  });

  it('gives the proof reason, not the payout reason, for a non-$1 market on an event that is exclusive and not proven', () => {
    const markets = bracketMarkets();
    markets.set(T72.ticker, { ...markets.get(T72.ticker)!, payout: { kind: 'fraction', reason: 'market-type' } as PayoutResult });
    const view = build(bracketContext({ proof: { kind: 'not-proven', reason: 'market-not-one-dollar' }, mutuallyExclusive: true, markets, fair: null }), [yes(T71.ticker)]);
    expect(view.kind).toBeNull();
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'market-not-one-dollar' });
  });

  it('withholds as event-not-found before no-legs and before the other gates', () => {
    const unprovenNoLegs = bracketContext({ proof: { kind: 'not-proven', reason: 'skipped-markets' }, mutuallyExclusive: true, fair: null });
    expect(build(unprovenNoLegs, [], { eventState: 'not-found' }).figures).toEqual({ kind: 'withheld', reason: 'event-not-found' });
    const notFound = { eventState: 'not-found' as const };
    expect(build(bracketContext(), [], notFound).figures).toEqual({ kind: 'withheld', reason: 'event-not-found' });
    expect(build(null, [], notFound).figures).toEqual({ kind: 'withheld', reason: 'event-not-found' });
    expect(build(null, [yes(T71.ticker)], notFound).figures).toEqual({ kind: 'withheld', reason: 'event-not-found' });
    expect(build(bracketContext(), [yes(T71.ticker)], notFound).figures).toEqual({ kind: 'withheld', reason: 'event-not-found' });
    const unproven = bracketContext({ proof: { kind: 'not-proven', reason: 'skipped-markets' }, mutuallyExclusive: true });
    expect(build(unproven, [yes(T71.ticker)], notFound).figures).toEqual({ kind: 'withheld', reason: 'event-not-found' });
    // With a state other than not-found, no legs comes after the context and the kind.
    for (const eventState of ['reading', 'ready', 'failed'] as const) {
      expect(build(bracketContext(), [], { eventState }).figures).toEqual({ kind: 'withheld', reason: 'no-legs' });
      expect(build(null, [], { eventState }).figures).toEqual({ kind: 'withheld', reason: 'no-fresh-event-read' });
    }
    for (const eventState of ['reading', 'failed'] as const) {
      expect(build(null, [yes(T71.ticker)], { eventState }).figures).toEqual({ kind: 'withheld', reason: 'no-fresh-event-read' });
      expect(build(bracketContext(), [yes(T71.ticker)], { eventState }).figures.kind).toBe('value');
    }
  });

  it('sends no kind, markets or holdings for a not-found event, whatever the context holds', () => {
    for (const holdsAny of [true, false, null]) {
      for (const legs of [[], [yes(T71.ticker)]]) {
        const view = build(bracketContext({ holdsAny }), legs, { eventState: 'not-found' });
        expect(view.figures).toEqual({ kind: 'withheld', reason: 'event-not-found' });
        expect(view.kind).toBeNull();
        expect(view.markets).toEqual([]);
        expect(view.holdsAny).toBeNull();
        expect(view.refusedLeg).toBeNull();
        expect(view.legs).toEqual(legs);
      }
    }
  });

  it('gives input-invalid, naming the leg, for a leg on a ticker the event does not have', () => {
    const view = build(bracketContext(), [yes(T71.ticker), yes('KXSYNB-NOPE')]);
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(view.refusedLeg).toBe(1);
    expect(view.kind).toBe('bracket');
  });

  it('names the first leg when several are on tickers the event does not have', () => {
    const view = build(bracketContext(), [yes(T71.ticker), yes('KXSYNB-NOPE'), yes(B71.ticker), yes('KXSYNB-NADA')]);
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(view.refusedLeg).toBe(1);
  });

  it('refuses the unknown ticker before the outcomes and before a leg with a bad quantity', () => {
    // T72 pays a fraction, which previewOutcomes would give as not-one-dollar, and leg 0 has a quantity legsCost refuses.
    const markets = bracketMarkets();
    markets.set(T72.ticker, { ...markets.get(T72.ticker)!, payout: { kind: 'fraction', reason: 'market-type' } as PayoutResult });
    const view = build(bracketContext({ markets }), [yes(T71.ticker, 0), yes('KXSYNB-NOPE')]);
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(view.refusedLeg).toBe(1);
    // Without the unknown ticker the outcomes' own reason shows, and no leg is named.
    const out = build(bracketContext({ markets }), [yes(T71.ticker)]);
    expect(out.figures).toEqual({ kind: 'withheld', reason: 'not-one-dollar' });
    expect(out.refusedLeg).toBeNull();
  });

  it('passes a pricing reason on, with the leg: a book too thin for its size', () => {
    const view = build(bracketContext(), [yes(T71.ticker, 500)]);
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
    expect(view.refusedLeg).toBe(0);
    // B71's asks hold 200: the second leg is the thin one.
    const second = build(bracketContext(), [yes(T71.ticker), yes(B71.ticker, 300)]);
    expect(second.figures).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
    expect(second.refusedLeg).toBe(1);
  });

  it('names no leg when the figures are a value, there are no legs or no context', () => {
    expect(build(bracketContext(), [yes(T71.ticker)]).refusedLeg).toBeNull();
    expect(build(bracketContext(), []).refusedLeg).toBeNull();
    expect(build(null, [yes(T71.ticker)]).refusedLeg).toBeNull();
  });

  it('lists the markets of the event with their labels in the order of the read, and none without a context', () => {
    const expected = BRACKETS.map((s) => ({ ticker: s.ticker, label: `Label ${s.ticker}` }));
    expect(build(bracketContext(), [yes(T71.ticker)]).markets).toEqual(expected);
    expect(build(bracketContext(), []).markets).toEqual(expected);
    expect(build(null, [yes(T71.ticker)]).markets).toEqual([]);
    expect(build(null, []).markets).toEqual([]);
  });
});

describe('buildPayoffView: a proven 3-bracket event', () => {
  // Legs: 100 YES on T71 (cost 400000 + 26900 = 426900) and 100 NO on B71 (cost 620000 + 26592 = 646592): 1073492 in all.
  // Winning pays 1000000 per leg. Outcomes along the line: T71 (both legs win: 2000000), B71 (none: 0), T72 (the NO leg: 1000000).
  const legs = [yes(T71.ticker), no(B71.ticker)];
  const buildView = () => build(bracketContext(), legs);
  const buildFigures = () => figuresOf(buildView());

  it('is a bracket preview with the legs as given', () => {
    const view = buildView();
    expect(view.kind).toBe('bracket');
    expect(view.legs).toEqual(legs);
  });

  it('lays the outcomes along the line, each with its payout and settle', () => {
    const f = buildFigures();
    expect(f.outcomes.map((o) => [o.lower, o.upper, o.yes, o.payout, o.settle])).toEqual([
      [null, { value: '71', inclusive: false }, [T71.ticker], 2_000_000, 926_508],
      [{ value: '71', inclusive: true }, { value: '72', inclusive: true }, [B71.ticker], 0, -1_073_492],
      [{ value: '72', inclusive: false }, null, [T72.ticker], 1_000_000, -73_492],
    ]);
  });

  it('costs what legsCost says, with one order per leg', () => {
    const f = buildFigures();
    expect(f.cost).toBe(1_073_492);
    const direct = legsCost({ legs, markets: bracketContext().markets, fee: FEE, grid: CENT_GRID });
    if (direct.kind !== 'value') throw new Error('expected a cost');
    expect(f.cost).toBe(direct.value.cost);
    expect(f.orders.map((o) => [o.ticker, o.side, o.quantity, o.typedPrice, o.price, o.feeBound, o.cost])).toEqual([
      [T71.ticker, 'yes', 100, null, 400_000, 26_900, 426_900],
      [B71.ticker, 'no', 100, null, 620_000, 26_592, 646_592],
    ]);
  });

  it('gives the best and worst settle and the one breakeven, where the settle turns into a profit', () => {
    const f = buildFigures();
    expect(f.maxProfit).toBe(926_508);
    expect(f.maxLoss).toBe(-1_073_492);
    expect(f.breakevens).toEqual([{ value: '71', inclusive: false }]);
  });

  it('closes now at the bids, after fees, with the profit or loss against the cost', () => {
    const f = buildFigures();
    // YES T71 sold 100 at 3800: 380000 less fee 16492 + 100 + 10000. NO B71 sold 100 at 5500 (10000 − the 4500 ask): 550000 less 17325 + 100 + 10000.
    expect(f.closeNow).toEqual({ kind: 'value', value: { proceeds: 930_000, feeBound: 54_017, value: 875_983, pnl: -197_509 } });
  });

  it("gives the market's view: each outcome's fair probability, the probability of a profit and the expected settle", () => {
    const f = buildFigures();
    expect(f.outcomes.map((o) => o.market)).toEqual([expect.closeTo(0.25, 9), expect.closeTo(0.45, 9), expect.closeTo(0.3, 9)]);
    if (f.market.kind !== 'value') throw new Error('expected the market view');
    expect(f.market.value.source).toBe('fair');
    expect(f.market.value.method).toBe('multiplicative');
    expect(f.market.value.pProfit).toBeCloseTo(0.25, 9);
    // 0.25 × 926508 − 0.45 × 1073492 − 0.30 × 73492 = 231627 − 483071.4 − 22047.6
    expect(f.market.value.expected).toBeCloseTo(-273_492, 4);
  });

  it("gives the owner's view as values: each outcome's own probability, the probability of a profit and the sum", () => {
    const f = buildFigures();
    expect(f.outcomes.map((o) => o.mine)).toEqual([0.3, 0.4, 0.3]);
    if (f.mine.kind !== 'value') throw new Error("expected the owner's view");
    expect(f.mine.value.pProfit).toBeCloseTo(0.3, 9);
    // 0.3 × 926508 − 0.4 × 1073492 − 0.3 × 73492 = 277952.4 − 429396.8 − 22047.6
    expect(f.mine.value.expected).toBeCloseTo(-173_492, 4);
    expect(f.mine.value.sumTenths).toBe(1000);
  });

  it("withholds the owner's view as owner-not-read while the file is loading or failed, and gives it when ready", () => {
    for (const ownerState of ['loading', 'failed'] as const) {
      // The store holds no values in these states, so "no probability" would be false.
      const out = build(bracketContext({ ownerState, owner: new Map() }), legs);
      const f = figuresOf(out);
      expect(out.ownerState).toBe(ownerState);
      expect(f.mine).toEqual({ kind: 'withheld', reason: 'owner-not-read' });
      expect(f.outcomes.map((o) => o.mine)).toEqual([null, null, null]);
      expect(f.market.kind).toBe('value');
    }
    const ready = build(bracketContext({ ownerState: 'ready' }), legs);
    expect(ready.ownerState).toBe('ready');
    expect(figuresOf(ready).mine.kind).toBe('value');
  });

  it("withholds the owner's view, and only that, when a value is missing", () => {
    const missing = figuresOf(build(bracketContext({ owner: new Map([[T71.ticker, 300], [T72.ticker, 300]]) }), legs));
    expect(missing.mine).toEqual({ kind: 'withheld', reason: 'no-probability' });
    expect(missing.outcomes.map((o) => o.mine)).toEqual([null, null, null]);
    expect(missing.market.kind).toBe('value');
    expect(missing.outcomes.map((o) => o.market)).not.toContain(null);
    expect(missing.cost).toBe(1_073_492);
  });

  it("withholds the market's view, and only that, when its fair numbers are withheld", () => {
    const out = figuresOf(build(bracketContext({ fair: { kind: 'withheld', reason: 'out-of-date' } }), legs));
    expect(out.market).toEqual({ kind: 'withheld', reason: 'out-of-date' });
    expect(out.outcomes.map((o) => o.market)).toEqual([null, null, null]);
    expect(out.mine.kind).toBe('value');
  });

  it('withholds only close-now when the bids are too thin to sell into', () => {
    const markets = bracketMarkets();
    markets.set(T71.ticker, ctxMarket(T71, [{ price: 4000, qty: 100 }], [{ price: 3800, qty: 50 }]));
    const g = figuresOf(build(bracketContext({ markets }), legs));
    expect(g.closeNow).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
    expect(g.cost).toBe(1_073_492);
  });

  it('prices a typed "what if" price, which is the quantity times the price plus one fee bound', () => {
    // 100 YES on T71 at 3000: 300000; fee ⌈7 × 100 × 3000 × 7000 / 1e6⌉ = 14700, + 100 + 10000.
    const g = figuresOf(build(bracketContext(), [yes(T71.ticker, 100, 3000)]));
    expect(g.orders[0]).toMatchObject({ typedPrice: 3000, price: 300_000, feeBound: 24_800, cost: 324_800 });
    expect(g.cost).toBe(324_800);
  });
});

describe('buildPayoffView: a proven bracket event, more cases', () => {
  it('cuts the outcomes by every market of the event, even with a leg on one market only', () => {
    // 100 YES on T71: cost 426900. The outcomes are still T71, B71 and T72.
    const g = figuresOf(build(bracketContext(), [yes(T71.ticker)]));
    expect(g.outcomes.map((o) => [o.yes, o.payout, o.settle])).toEqual([
      [[T71.ticker], 1_000_000, 573_100],
      [[B71.ticker], 0, -426_900],
      [[T72.ticker], 0, -426_900],
    ]);
  });

  it("keeps each outcome's own probabilities, with values that do not read the same from either end", () => {
    // Owner 200, 500, 300 along the line. Settles 926508, -1073492, -73492 (legs: 100 YES on T71 and 100 NO on B71).
    const owner = new Map([[T71.ticker, 200], [B71.ticker, 500], [T72.ticker, 300]]);
    const g = figuresOf(build(bracketContext({ owner }), [yes(T71.ticker), no(B71.ticker)]));
    expect(g.outcomes.map((o) => o.mine)).toEqual([0.2, 0.5, 0.3]);
    expect(g.outcomes.map((o) => o.market)).toEqual([expect.closeTo(0.25, 9), expect.closeTo(0.45, 9), expect.closeTo(0.3, 9)]);
    if (g.mine.kind !== 'value' || g.market.kind !== 'value') throw new Error('expected both views');
    expect(g.mine.value.pProfit).toBeCloseTo(0.2, 9);
    // 0.2 x 926508 - 0.5 x 1073492 - 0.3 x 73492 = 185301.6 - 536746 - 22047.6
    expect(g.mine.value.expected).toBeCloseTo(-373_492, 4);
    expect(g.mine.value.total).toBeCloseTo(1, 9);
    expect(g.market.value.total).toBeCloseTo(1, 9);
    expect(g.market.value.adjusted).toBe(false);
  });

  it('passes the total of the probabilities on, so a mis-sum shows', () => {
    const owner = new Map([[T71.ticker, 200], [B71.ticker, 500], [T72.ticker, 400]]);
    const g = figuresOf(build(bracketContext({ owner }), [yes(T71.ticker), no(B71.ticker)]));
    if (g.mine.kind !== 'value') throw new Error('expected the owner view');
    expect(g.mine.value.total).toBeCloseTo(1.1, 9);
    expect(g.mine.value.sumTenths).toBe(1100);
    expect(g.mine.value.pProfit).toBeCloseTo(0.2, 9);
  });

  it('withholds only the odds that could not be worked: a probability over 1 in the fair numbers', () => {
    const good = bracketFair();
    if (good.kind !== 'value') throw new Error('expected fair numbers');
    const bad: Valued<FairProbabilities> = {
      kind: 'value',
      value: { ...good.value, markets: good.value.markets.map((m) => (m.ticker === T71.ticker ? { ...m, yes: 1.5 } : m)) },
    };
    const g = figuresOf(build(bracketContext({ fair: bad }), [yes(T71.ticker), no(B71.ticker)]));
    expect(g.market).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(g.mine.kind).toBe('value');
    expect(g.cost).toBe(1_073_492);
  });
});

describe('buildPayoffView: interest', () => {
  const legs = [yes(T71.ticker), no(B71.ticker)];

  it('is worked per order: only the order whose market closes past 30 days counts, for its own days', () => {
    // T71 closes in 10 days, B71 in 60, and the unused T72 in 90. Only the NO order on B71 counts: 646592 x 0.035 x 60 / 365 = 3720.1.
    const g = figuresOf(build(bracketContext({}, { t71: 10, b71: 60, t72: 90 }), legs));
    expect(g.interest).toEqual({ days: 60, amount: 3720, rate: 0.035 });
  });

  it('adds up the orders that count, each to its own close, with the longest days', () => {
    // T71 at 60 days: 426900 x 0.035 x 60 / 365 = 2456.1. B71 at 40 days: 646592 x 0.035 x 40 / 365 = 2480.08. T72 (90 days) is not a leg.
    const g = figuresOf(build(bracketContext({}, { t71: 60, b71: 40, t72: 90 }), legs));
    expect(g.interest).toEqual({ days: 60, amount: 4936, rate: 0.035 });
  });

  it('uses the rate it is given', () => {
    // Only T71's order counts: 426900 x 0.05 x 60 / 365 = 3508.77
    const g = figuresOf(build(bracketContext({}, { t71: 60 }), legs, { interestRate: 0.05 }));
    expect(g.interest).toEqual({ days: 60, amount: 3508, rate: 0.05 });
  });

  it('is null when the settings are not read', () => {
    expect(figuresOf(build(bracketContext({}, { t71: 60 }), legs, { settingsRead: false })).interest).toBeNull();
  });

  it('is null at 10 days, which is not long-dated', () => {
    expect(figuresOf(build(bracketContext({}, { t71: 10, b71: 10 }), legs)).interest).toBeNull();
  });

  it('is null when no leg market has a close time', () => {
    const markets = bracketMarkets();
    markets.set(T71.ticker, { ...markets.get(T71.ticker)!, closeTs: null });
    markets.set(B71.ticker, { ...markets.get(B71.ticker)!, closeTs: null });
    expect(figuresOf(build(bracketContext({ markets }), legs)).interest).toBeNull();
  });
});

describe('buildPayoffView: holdsAny', () => {
  it('passes the context\'s answer through, with or without figures', () => {
    for (const holdsAny of [true, false, null]) {
      expect(build(bracketContext({ holdsAny }), [yes(T71.ticker)]).holdsAny).toBe(holdsAny);
      expect(build(bracketContext({ holdsAny }), []).holdsAny).toBe(holdsAny);
    }
  });
});

// ---- A threshold ladder -----------------------------------------------------------------------------------------------

describe('buildPayoffView: a threshold ladder', () => {
  const G100: Strike = { ticker: 'KXSYNT-G100', strikeType: 'greater', floorStrike: '100', capStrike: null };
  const GE110: Strike = { ticker: 'KXSYNT-GE110', strikeType: 'greater_or_equal', floorStrike: '110', capStrike: null };
  const G120: Strike = { ticker: 'KXSYNT-G120', strikeType: 'greater', floorStrike: '120', capStrike: null };
  const LADDER = [G100, GE110, G120];
  // P(>100) 60%, P(≥110) 40%, P(>120) 10%: bins (-inf, 100] 0.4, (100, 110) 0.2, [110, 120] 0.3, (120, inf) 0.1.
  const prices: Record<string, number> = { [G100.ticker]: 6000, [GE110.ticker]: 4000, [G120.ticker]: 1000 };

  function ladderDistribution(): Valued<Distribution> {
    const ladder = thresholdView({
      rows: ROWS,
      mutuallyExclusive: false,
      skipped: 0,
      markets: LADDER.map((s) => ({ ...s, customStrike: null, unreadable: [], payout: PAYS, quote: quoteAt(prices[s.ticker]!) })),
    });
    if (ladder === null || ladder.distribution.kind !== 'value') throw new Error('expected a distribution');
    return ladder.distribution;
  }

  const markets = new Map<string, CtxMarket>([
    [G100.ticker, ctxMarket(G100, [{ price: 4000, qty: 100 }], [{ price: 3800, qty: 150 }])],
    [GE110.ticker, ctxMarket(GE110, [{ price: 3000, qty: 100 }], [{ price: 2800, qty: 150 }])],
    [G120.ticker, ctxMarket(G120, [{ price: 1000, qty: 100 }], [{ price: 900, qty: 150 }])],
  ]);
  const ladderContext = (): PayoffContext => ({
    eventTicker: 'KXSYNT',
    mutuallyExclusive: false,
    proof: { kind: 'not-proven', reason: 'not-mutually-exclusive' },
    markets,
    order: LADDER.map((s) => s.ticker),
    fee: FEE,
    fair: null,
    distribution: ladderDistribution(),
    owner: new Map([[G100.ticker, 700], [GE110.ticker, 300]]),
    ownerState: 'ready',
    holdsAny: true,
    now: NOW,
  });
  const buildOut = () =>
    buildPayoffView({ eventTicker: 'KXSYNT', eventState: 'ready', context: ladderContext(), legs: [yes(G100.ticker), yes(GE110.ticker)], presets: [], interestRate: 0.035, settingsRead: true });

  it('withholds as no-legs, with the threshold kind, when a ladder has no legs', () => {
    const out = buildPayoffView({ eventTicker: 'KXSYNT', eventState: 'ready', context: ladderContext(), legs: [], presets: [], interestRate: 0.035, settingsRead: true });
    expect(out.kind).toBe('threshold');
    expect(out.figures).toEqual({ kind: 'withheld', reason: 'no-legs' });
  });

  it('is a threshold preview cut by the legs\' markets only', () => {
    const out = buildOut();
    const f = figuresOf(out);
    expect(out.kind).toBe('threshold');
    expect(out.holdsAny).toBe(true);
    expect(f.outcomes.map((o) => [o.lower, o.upper, o.yes])).toEqual([
      [null, { value: '100', inclusive: true }, []],
      [{ value: '100', inclusive: false }, { value: '110', inclusive: false }, [G100.ticker]],
      [{ value: '110', inclusive: true }, null, [G100.ticker, GE110.ticker]],
    ]);
  });

  it('costs both legs and settles each outcome', () => {
    const f = figuresOf(buildOut());
    // 100 at 4000: 426900; 100 at 3000: 300000 + (14700 + 100 + 10000) = 324800. Total 751700.
    expect(f.cost).toBe(751_700);
    expect(f.outcomes.map((o) => o.settle)).toEqual([-751_700, 248_300, 1_248_300]);
    expect(f.breakevens).toEqual([{ value: '100', inclusive: true }]);
  });

  it('gives the market view from the reference distribution, labelled reference, with no method', () => {
    const f = figuresOf(buildOut());
    expect(f.outcomes.map((o) => o.market)).toEqual([expect.closeTo(0.4, 6), expect.closeTo(0.2, 6), expect.closeTo(0.4, 6)]);
    if (f.market.kind !== 'value') throw new Error('expected the market view');
    expect(f.market.value.source).toBe('reference');
    expect(f.market.value.method).toBeNull();
    expect(f.market.value.pProfit).toBeCloseTo(0.6, 6);
    // 0.4 × −751700 + 0.2 × 248300 + 0.4 × 1248300
    expect(f.market.value.expected).toBeCloseTo(248_300, 3);
  });

  it("gives the owner's view from the nested ranges: 70% above 100 and 30% from 110", () => {
    const f = figuresOf(buildOut());
    expect(f.outcomes.map((o) => o.mine)).toEqual([expect.closeTo(0.3, 9), expect.closeTo(0.4, 9), expect.closeTo(0.3, 9)]);
    if (f.mine.kind !== 'value') throw new Error("expected the owner's view");
    expect(f.mine.value.pProfit).toBeCloseTo(0.7, 9);
    expect(f.mine.value.sumTenths).toBeNull();
  });

  const run = (c: PayoffContext, legs: PayoffLeg[]) => buildPayoffView({ eventTicker: 'KXSYNT', eventState: 'ready', context: c, legs, presets: [], interestRate: 0.035, settingsRead: true });

  it("keeps the owner's values on the nested ranges apart, with values that do not read the same from either end", () => {
    // 80% above 100, 30% from 110: (-inf, 100] 0.2, (100, 110) 0.5, [110, inf) 0.3. Settles -751700, 248300, 1248300.
    const g = figuresOf(run({ ...ladderContext(), owner: new Map([[G100.ticker, 800], [GE110.ticker, 300]]) }, [yes(G100.ticker), yes(GE110.ticker)]));
    expect(g.outcomes.map((o) => o.mine)).toEqual([expect.closeTo(0.2, 9), expect.closeTo(0.5, 9), expect.closeTo(0.3, 9)]);
    if (g.mine.kind !== 'value') throw new Error("expected the owner's view");
    expect(g.mine.value.pProfit).toBeCloseTo(0.8, 9);
    // 0.2 x -751700 + 0.5 x 248300 + 0.3 x 1248300 = -150340 + 124150 + 374490
    expect(g.mine.value.expected).toBeCloseTo(348_300, 3);
    expect(g.mine.value.total).toBeCloseTo(1, 9);
  });

  it('cuts the line once for two legs on one market, one on each side', () => {
    // YES G100 at the 4000 ask: 426900. NO G100 at 10000 - the 3800 bid = 6200: 620000 + 26592 = 646592. Total 1073492. One of the two wins: 1000000.
    const out2 = run(ladderContext(), [yes(G100.ticker), no(G100.ticker)]);
    const g = figuresOf(out2);
    expect(g.outcomes.map((o) => [o.lower, o.upper, o.yes, o.settle])).toEqual([
      [null, { value: '100', inclusive: true }, [], -73_492],
      [{ value: '100', inclusive: false }, null, [G100.ticker], -73_492],
    ]);
    expect(g.orders.length).toBe(2);
    expect(g.cost).toBe(1_073_492);
    expect(g.outcomes.map((o) => o.market)).toEqual([expect.closeTo(0.4, 6), expect.closeTo(0.6, 6)]);
    expect(g.outcomes.map((o) => o.mine)).toEqual([expect.closeTo(0.3, 9), expect.closeTo(0.7, 9)]);
  });

  it("gives a ladder event's market view from its distribution, even when the context holds fair numbers", () => {
    const g = figuresOf(run({ ...ladderContext(), fair: bracketFair() }, [yes(G100.ticker), yes(GE110.ticker)]));
    if (g.market.kind !== 'value') throw new Error('expected the market view');
    expect(g.market.value.source).toBe('reference');
    expect(g.market.value.adjusted).toBe(false);
  });

  it("gives a bracket event's market view from its fair numbers only: no fair numbers is not-proven, whatever the distribution", () => {
    const g = figuresOf(build(bracketContext({ fair: null, distribution: ladderDistribution() }), [yes(T71.ticker)]));
    expect(g.market).toEqual({ kind: 'withheld', reason: 'not-proven' });
    const both = figuresOf(build(bracketContext({ distribution: ladderDistribution() }), [yes(T71.ticker)]));
    if (both.market.kind !== 'value') throw new Error('expected the market view');
    expect(both.market.value.source).toBe('fair');
  });

  it('marks a fitted distribution as adjusted', () => {
    // P(>100) 40% under P(>=110) 50% is not a ladder: the fit changes a price.
    const odd: Record<string, number> = { [G100.ticker]: 4000, [GE110.ticker]: 5000, [G120.ticker]: 1000 };
    const fitted = thresholdView({
      rows: ROWS,
      mutuallyExclusive: false,
      skipped: 0,
      markets: LADDER.map((s) => ({ ...s, customStrike: null, unreadable: [], payout: PAYS, quote: quoteAt(odd[s.ticker]!) })),
    });
    if (fitted === null || fitted.distribution.kind !== 'value') throw new Error('expected a distribution');
    expect(fitted.distribution.value.adjusted).toBe(true);
    const g = figuresOf(run({ ...ladderContext(), distribution: fitted.distribution }, [yes(G100.ticker), yes(GE110.ticker)]));
    if (g.market.kind !== 'value') throw new Error('expected the market view');
    expect(g.market.value.adjusted).toBe(true);
  });

  it('has a null kind and the proof reason for a one-direction ladder on an event that is mutually exclusive and not proven', () => {
    const c: PayoffContext = { ...ladderContext(), mutuallyExclusive: true, proof: { kind: 'not-proven', reason: 'no-numeric-bounds' } };
    const v = run(c, [yes(G100.ticker)]);
    expect(v.kind).toBeNull();
    expect(v.figures).toEqual({ kind: 'withheld', reason: 'no-numeric-bounds' });
  });

  it('names the leg, as input-invalid, when the first leg is on a ticker the ladder does not have', () => {
    // The ladder's outcomes are cut by the legs' own markets, so only the early refusal names the leg.
    const first = run(ladderContext(), [yes('KXSYNT-NOPE'), yes(G100.ticker)]);
    expect(first.figures).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(first.refusedLeg).toBe(0);
    const second = run(ladderContext(), [yes(G100.ticker), yes('KXSYNT-NOPE')]);
    expect(second.figures).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(second.refusedLeg).toBe(1);
  });

  it('lists the markets of the ladder with their labels', () => {
    const out = buildOut();
    expect(out.markets).toEqual(LADDER.map((s) => ({ ticker: s.ticker, label: `Label ${s.ticker}` })));
  });
});
