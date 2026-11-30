import type { PayoffLeg, PayoffPresetCard, PayoffPresetSpec, PayoffPresets, ValueFigure } from '@improvedbroccoli/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Level } from '../live/order-book';
import { CENT_GRID } from '../pricing/fees';
import { legsCost } from '../pricing/legs';
import { thresholdView, type Distribution } from '../pricing/threshold';
import type { PayoutResult, ProofResult, Valued } from '../pricing/types';
import type { PayoffContext } from './event-rows';
import { buildPayoffView } from './payoff-view';
import { B71, BANDS, BRACKETS, DAY, FEE, NOW, PAYS, PROVEN, ROWS, T71, T72, bracketFair, keysOf, quoteAt, type Strike } from '../pricing/pricing-test-support';
import { buildPresets } from './payoff-presets';

// What the mock of `candidateBuilds` does (the safeguard on the legs, the cache's counts, the view's catch): it counts its calls, can add
// builds to what the real one proposes, and can throw. The real one is wrapped, so every other test sees the real candidates.
type Candidates = ReturnType<typeof import('../pricing/presets').candidateBuilds>;
const hooks = vi.hoisted(() => ({
  calls: 0,
  extra: null as null | ((real: Candidates, target: readonly boolean[]) => Candidates),
  fail: false,
}));
vi.mock('../pricing/presets', async (importOriginal) => {
  const real = await importOriginal<typeof import('../pricing/presets')>();
  return {
    ...real,
    candidateBuilds: (...args: Parameters<typeof real.candidateBuilds>) => {
      hooks.calls++;
      if (hooks.fail) throw new Error('a fault while proposing builds');
      const out = real.candidateBuilds(...args);
      return hooks.extra === null ? out : [...out, ...hooks.extra(out, args[2])];
    },
  };
});
afterEach(() => {
  hooks.extra = null;
  hooks.fail = false;
});

// Every value is invented. Prices in $0.0001, quantities in 0.01 contracts, money in $0.000001; one winning
// 0.01 contract pays 10000. The builders are the payoff view's tests' own (payoff-view.test.ts).


type CtxMarket = PayoffContext['markets'] extends ReadonlyMap<string, infer M> ? M : never;

function ctxMarket(s: Strike, asks: Level[], bids: Level[]): CtxMarket {
  return { ...s, customStrike: null, unreadable: [], payout: PAYS, status: 'active', book: { live: true, bids, asks }, priceBands: BANDS, closeTs: NOW + 10 * DAY, label: `Label ${s.ticker}` };
}

const spec = (kind: PayoffPresetSpec['kind'], from: number | null, to: number | null, quantity = 100): PayoffPresetSpec => ({ kind, from, to, quantity });
const sides = (legs: PayoffLeg[]) => legs.map((l) => `${l.side}:${l.ticker}`);

function presetsOf(r: ValueFigure<PayoffPresets>): PayoffPresets {
  if (r.kind !== 'value') throw new Error(`withheld: ${r.reason}`);
  return r.value;
}
function cardOf(r: ValueFigure<PayoffPresets>, i = 0): PayoffPresetCard {
  const card = presetsOf(r).cards[i];
  if (card === undefined || card.kind !== 'value') throw new Error(`no card ${i}: ${card === undefined ? 'missing' : card.reason}`);
  return card.value;
}
function figuresOf(b: PayoffPresetCard['builds'][number]) {
  if (b.figures.kind !== 'value') throw new Error(`build withheld: ${b.figures.reason}`);
  return b.figures.value;
}

// ---- A proven 3-bracket event: T71 (below 71), B71 (71 to 72), T72 (above 72) -------------------------------------------


function bracketMarkets(): Map<string, CtxMarket> {
  return new Map([
    [T71.ticker, ctxMarket(T71, [{ price: 4000, qty: 100 }], [{ price: 3800, qty: 150 }])],
    [B71.ticker, ctxMarket(B71, [{ price: 4500, qty: 200 }], [{ price: 3800, qty: 150 }])],
    [T72.ticker, ctxMarket(T72, [{ price: 3200, qty: 200 }], [{ price: 3000, qty: 200 }])],
  ]);
}

function bracketContext(over: Partial<PayoffContext> = {}): PayoffContext {
  return {
    eventTicker: 'KXSYNB',
    mutuallyExclusive: true,
    proof: PROVEN,
    markets: bracketMarkets(),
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

/** What the legs cost against the books of `context`, by the pricing core directly. */
function costOf(context: PayoffContext, legs: PayoffLeg[]): number {
  const r = legsCost({ legs, markets: context.markets, fee: context.fee, grid: CENT_GRID });
  if (r.kind !== 'value') throw new Error('expected a cost');
  return r.value.cost;
}

describe('buildPresets: a proven bracket event', () => {
  const context = bracketContext();
  const run = (...specs: PayoffPresetSpec[]) => buildPresets(context, 'bracket', specs);

  it('lays the line out along the outcomes, each with its market probability', () => {
    const line = presetsOf(run(spec('above', 1, null))).line;
    expect(line.map((o) => [o.lower, o.upper])).toEqual([
      [null, { value: '71', inclusive: false }],
      [{ value: '71', inclusive: true }, { value: '72', inclusive: true }],
      [{ value: '72', inclusive: false }, null],
    ]);
    expect(line.map((o) => o.market)).toEqual([expect.closeTo(0.25, 9), expect.closeTo(0.45, 9), expect.closeTo(0.3, 9)]);
  });

  it("gives 'above' a YES build and a NO build, all legs at the card's size on the live book, the cheaper one marked", () => {
    // Above outcome 1: B71 and T72 (YES on both) or NO on T71. NO T71 costs 100 at 6200 plus its fee bound.
    const card = cardOf(run(spec('above', 1, null)));
    expect(card.spec).toEqual({ kind: 'above', from: 1, to: 2, quantity: 100 });
    expect(card.builds.map((b) => sides(b.legs))).toEqual([[`yes:${B71.ticker}`, `yes:${T72.ticker}`], [`no:${T71.ticker}`]]);
    for (const b of card.builds) {
      for (const l of b.legs) expect(l).toMatchObject({ quantity: 100, price: null });
      expect(b.refusedLeg).toBeNull();
    }
    const [yesBuild, noBuild] = card.builds.map(figuresOf);
    expect(noBuild!.cost).toBe(646_592);
    expect(yesBuild!.cost).toBe(costOf(context, card.builds[0]!.legs));
    // Both pay nothing on the lowest outcome, so the floor is 0 and net is the cost.
    expect([yesBuild!.guaranteed, noBuild!.guaranteed]).toEqual([0, 0]);
    expect([yesBuild!.net, noBuild!.net]).toEqual([yesBuild!.cost, noBuild!.cost]);
    expect(noBuild!.net).toBeLessThan(yesBuild!.net);
    expect(card.cheapest).toBe(1);
    // NO T71: 1,000,000 on outcomes 1 and 2, 0 on outcome 0; its settle is the payout less the cost.
    expect(noBuild!.maxProfit).toBe(1_000_000 - 646_592);
    expect(noBuild!.maxLoss).toBe(-646_592);
  });

  it("gives 'below' its target from outcome 0, and compares builds on net, not cost", () => {
    const card = cardOf(run(spec('below', null, 0)));
    expect(card.spec).toEqual({ kind: 'below', from: 0, to: 0, quantity: 100 });
    expect(card.builds.map((b) => sides(b.legs))).toEqual([[`yes:${T71.ticker}`], [`no:${B71.ticker}`, `no:${T72.ticker}`]]);
    expect(figuresOf(card.builds[0]!).cost).toBe(426_900);
    // The NO pair pays 1 on outcome 0 and 2 on the others: the floor is $1 a contract, and the target adds one more there.
    const pair = figuresOf(card.builds[1]!);
    expect(pair.guaranteed).toBe(1_000_000);
    expect(pair.net).toBe(pair.cost - 1_000_000);
    // The pair costs more than the single YES leg but nets less, so it is the cheaper build.
    expect(pair.cost).toBeGreaterThan(figuresOf(card.builds[0]!).cost);
    expect(pair.net).toBeLessThan(figuresOf(card.builds[0]!).net);
    expect(card.cheapest).toBe(1);
  });

  it('marks the YES build cheapest when the NO books are wide', () => {
    const markets = bracketMarkets();
    for (const s of [T71, B71, T72]) markets.set(s.ticker, { ...markets.get(s.ticker)!, book: { live: true, asks: markets.get(s.ticker)!.book.asks, bids: [{ price: 500, qty: 300 }] } });
    const card = cardOf(buildPresets(bracketContext({ markets }), 'bracket', [spec('below', null, 0)]));
    expect(card.builds.map((b) => sides(b.legs))).toEqual([[`yes:${T71.ticker}`], [`no:${B71.ticker}`, `no:${T72.ticker}`]]);
    expect(card.cheapest).toBe(0);
  });

  it('can have the NO build cheaper through its floor, not only its cost', () => {
    // Inside outcome 1 alone: YES B71 costs ~477k; the NO pair costs ~1.37M but pays at least $1 whatever happens.
    const card = cardOf(run(spec('inside', 1, 1)));
    const [yesBuild, noPair] = card.builds.map(figuresOf);
    expect(noPair!.cost).toBeGreaterThan(yesBuild!.cost);
    expect(noPair!.guaranteed).toBe(1_000_000);
    expect(noPair!.net).toBeLessThan(yesBuild!.net);
    expect(card.cheapest).toBe(1);
  });

  it("builds 'inside', 'outside' and 'not' with the right legs and the resolved spec", () => {
    const inside = cardOf(run(spec('inside', 0, 1)));
    expect(inside.spec).toEqual({ kind: 'inside', from: 0, to: 1, quantity: 100 });
    expect(inside.builds.map((b) => sides(b.legs))).toEqual([[`yes:${T71.ticker}`, `yes:${B71.ticker}`], [`no:${T72.ticker}`]]);

    const outside = cardOf(run(spec('outside', 0, 1)));
    expect(outside.spec).toEqual({ kind: 'outside', from: 0, to: 1, quantity: 100 });
    expect(outside.builds.map((b) => sides(b.legs))).toEqual([[`yes:${T72.ticker}`], [`no:${T71.ticker}`, `no:${B71.ticker}`]]);
    expect(outside.narrowing).toBeNull();

    // 'not' ignores `to`: every outcome but 1.
    const not = cardOf(run(spec('not', 1, 2)));
    expect(not.spec).toEqual({ kind: 'not', from: 1, to: 1, quantity: 100 });
    expect(not.builds.map((b) => sides(b.legs))).toEqual([[`yes:${T71.ticker}`, `yes:${T72.ticker}`], [`no:${B71.ticker}`]]);
    expect(not.narrowing).toBeNull();
  });

  it("gives each build's odds under both views", () => {
    const card = cardOf(run(spec('above', 1, null)));
    const b = figuresOf(card.builds[1]!); // NO T71: wins on outcomes 1 and 2, settle +353408 there and -646592 on outcome 0
    if (b.market.kind !== 'value' || b.mine.kind !== 'value') throw new Error('expected both views');
    expect(b.market.value.pProfit).toBeCloseTo(0.75, 9);
    expect(b.mine.value.pProfit).toBeCloseTo(0.7, 9);
    // 0.25 × -646592 + 0.75 × 353408
    expect(b.market.value.expected).toBeCloseTo(0.25 * -646_592 + 0.75 * 353_408, 3);
    expect(b.market.value.total).toBeCloseTo(1, 9);
  });

  it('narrows a run one outcome at a time from its less likely end, each step by its cheapest build', () => {
    // 'above' from 1 is outcomes 1..2 (45% and 30%): the less likely end, outcome 2, goes, leaving outcome 1 alone.
    const card = cardOf(run(spec('above', 1, null), spec('inside', 1, 1)));
    expect(card.narrowing).toHaveLength(1);
    const step = card.narrowing![0]!;
    expect([step.from, step.to]).toEqual([1, 1]);
    // The step is the cheapest build of "inside outcome 1": the NO pair (see above), two legs.
    const inside = cardOf(run(spec('inside', 1, 1)));
    const cheapest = figuresOf(inside.builds[inside.cheapest!]!);
    if (step.figures.kind !== 'value') throw new Error('expected a step');
    expect(step.figures.value).toEqual({
      legs: inside.builds[inside.cheapest!]!.legs.length,
      cost: cheapest.cost,
      maxProfit: cheapest.maxProfit,
      pProfit: cheapest.market.kind === 'value' ? cheapest.market.value.pProfit : null,
    });
    expect(step.figures.value.pProfit).not.toBeNull();
  });

  it("narrows 'inside' from the less likely end by the market's probabilities", () => {
    // Outcomes 0..1 hold 25% and 45%: outcome 0 goes first.
    const card = cardOf(run(spec('inside', 0, 1)));
    expect(card.narrowing!.map((s) => [s.from, s.to])).toEqual([[1, 1]]);
    expect(cardOf(run(spec('below', null, 1))).narrowing!.map((s) => [s.from, s.to])).toEqual([[1, 1]]);
  });

  it('resolves a default target from the market view', () => {
    // Probabilities below reach one half at edge 2, so 'above' starts at outcome 2; the likeliest outcome is 1.
    const above = cardOf(run(spec('above', null, null)));
    expect(above.spec).toMatchObject({ from: 2, to: 2 });
    expect(above.builds.length).toBeGreaterThan(0);
    const below = cardOf(run(spec('below', null, null)));
    expect(below.spec).toMatchObject({ from: 0, to: 1 });
    const not = cardOf(run(spec('not', null, null)));
    expect(not.spec).toMatchObject({ from: 1, to: 1 });
    // A range around the likeliest outcome would be the whole line, so its upper end gives up its default.
    const inside = cardOf(run(spec('inside', null, null)));
    expect(inside.spec).toMatchObject({ from: 0, to: 1 });
  });

  it("withholds a card whose settings make no target as 'input-invalid', while the other cards still build", () => {
    const r = run(spec('above', 0, null), spec('below', null, 0), spec('inside', 2, 1), spec('not', 7, null));
    const cards = presetsOf(r).cards;
    expect(cards.map((c) => c.kind)).toEqual(['withheld', 'value', 'withheld', 'withheld']);
    expect(cards[0]).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(cards[2]).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(cards[3]).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(cardOf(r, 1).builds.length).toBe(2);
  });

  it('withholds a build the books cannot fill with its reason, naming the leg, and never marks it cheapest', () => {
    // 160 contracts of 0.01: B71 and T72 asks hold 200 each, but T71's bids hold 150, so the NO build (the cheaper one at this size) can't be filled.
    const card = cardOf(run(spec('above', 1, null, 160)));
    expect(card.builds.map((b) => b.figures.kind)).toEqual(['value', 'withheld']);
    expect(card.builds[1]!.figures).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
    expect(card.builds[1]!.refusedLeg).toBe(0);
    expect(card.builds[0]!.refusedLeg).toBeNull();
    // A refused build still lists its legs.
    expect(sides(card.builds[1]!.legs)).toEqual([`no:${T71.ticker}`]);
    expect(card.cheapest).toBe(0);
    // The narrowing's step is the cheapest of its own run's builds: "inside outcome 1" has a YES build that fits.
    expect(card.narrowing![0]!.figures.kind).toBe('value');
  });

  it('has no cheapest when no build can be priced, and the narrowing says why', () => {
    const card = cardOf(run(spec('above', 1, null, 250)));
    expect(card.builds.every((b) => b.figures.kind === 'withheld')).toBe(true);
    expect(card.builds.map((b) => b.refusedLeg)).toEqual([0, 0]);
    expect(card.cheapest).toBeNull();
    expect(card.narrowing![0]!.figures).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
  });

  it("withholds the market's odds, and only those, when the market's view is withheld, and the line has no probabilities", () => {
    const r = buildPresets(bracketContext({ fair: { kind: 'withheld', reason: 'out-of-date' } }), 'bracket', [spec('above', 1, null)]);
    expect(presetsOf(r).line.map((o) => o.market)).toEqual([null, null, null]);
    const card = cardOf(r);
    for (const b of card.builds) {
      const f = figuresOf(b);
      expect(f.market).toEqual({ kind: 'withheld', reason: 'out-of-date' });
      expect(f.mine.kind).toBe('value');
    }
    expect(card.cheapest).toBe(1);
    // The narrowing's probability of a profit is the market's view, so it is null.
    const step = card.narrowing![0]!.figures;
    if (step.kind !== 'value') throw new Error('expected a step');
    expect(step.value.pProfit).toBeNull();
  });

  it("withholds the owner's odds, and only those, when the owner's view is withheld", () => {
    const owner = new Map([[T71.ticker, 300], [T72.ticker, 300]]);
    const card = cardOf(buildPresets(bracketContext({ owner }), 'bracket', [spec('above', 1, null)]));
    for (const b of card.builds) {
      const f = figuresOf(b);
      expect(f.mine).toEqual({ kind: 'withheld', reason: 'no-probability' });
      expect(f.market.kind).toBe('value');
    }
  });

  it("withholds the owner's odds as owner-not-read while the file is not read, and gives them when it is", () => {
    for (const ownerState of ['loading', 'failed'] as const) {
      const card = cardOf(buildPresets(bracketContext({ ownerState, owner: new Map() }), 'bracket', [spec('above', 1, null)]));
      for (const b of card.builds) {
        const f = figuresOf(b);
        expect(f.mine).toEqual({ kind: 'withheld', reason: 'owner-not-read' });
        expect(f.market.kind).toBe('value');
      }
    }
    const ready = cardOf(buildPresets(bracketContext({ ownerState: 'ready' }), 'bracket', [spec('above', 1, null)]));
    expect(figuresOf(ready.builds[0]!).mine.kind).toBe('value');
  });

  it("withholds a card's odds as 'input-invalid' when the probabilities do not suit the outcomes", () => {
    const good = bracketFair();
    if (good.kind !== 'value') throw new Error('expected fair numbers');
    const bad: Valued<typeof good.value> = { kind: 'value', value: { ...good.value, markets: good.value.markets.map((m) => (m.ticker === T71.ticker ? { ...m, yes: 1.5 } : m)) } };
    const card = cardOf(buildPresets(bracketContext({ fair: bad }), 'bracket', [spec('above', 1, null)]));
    expect(figuresOf(card.builds[0]!).market).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });

  it("returns the line's own reason when the outcome line cannot be built", () => {
    const markets = bracketMarkets();
    markets.set(T72.ticker, { ...markets.get(T72.ticker)!, payout: { kind: 'fraction', reason: 'market-type' } as PayoutResult });
    expect(buildPresets(bracketContext({ markets }), 'bracket', [spec('above', 1, null)])).toEqual({ kind: 'withheld', reason: 'not-one-dollar' });
  });

  it('gives no cards for no specs', () => {
    expect(presetsOf(run()).cards).toEqual([]);
  });
});

// ---- A threshold ladder ----------------------------------------------------------------------------------------------------

describe('buildPresets: a threshold ladder', () => {
  const G100: Strike = { ticker: 'KXSYNT-G100', strikeType: 'greater', floorStrike: '100', capStrike: null };
  const GE110: Strike = { ticker: 'KXSYNT-GE110', strikeType: 'greater_or_equal', floorStrike: '110', capStrike: null };
  const G120: Strike = { ticker: 'KXSYNT-G120', strikeType: 'greater', floorStrike: '120', capStrike: null };
  const LADDER = [G100, GE110, G120];
  // P(>100) 60%, P(>=110) 40%, P(>120) 10%: outcomes (-inf, 100] 0.4, (100, 110) 0.2, [110, 120] 0.3, (120, inf) 0.1.
  const prices: Record<string, number> = { [G100.ticker]: 6000, [GE110.ticker]: 4000, [G120.ticker]: 1000 };

  function distribution(): Valued<Distribution> {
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
  const context: PayoffContext = {
    eventTicker: 'KXSYNT',
    mutuallyExclusive: false,
    proof: { kind: 'not-proven', reason: 'not-mutually-exclusive' },
    markets,
    order: LADDER.map((s) => s.ticker),
    fee: FEE,
    fair: null,
    distribution: distribution(),
    owner: new Map([[G100.ticker, 700], [GE110.ticker, 300], [G120.ticker, 100]]),
    ownerState: 'ready',
    holdsAny: true,
    now: NOW,
  };
  const run = (...specs: PayoffPresetSpec[]) => buildPresets(context, 'threshold', specs);

  it("cuts the line by every market of the ladder, with the reference view's probabilities", () => {
    const line = presetsOf(run(spec('above', 2, null))).line;
    expect(line.map((o) => [o.lower, o.upper])).toEqual([
      [null, { value: '100', inclusive: true }],
      [{ value: '100', inclusive: false }, { value: '110', inclusive: false }],
      [{ value: '110', inclusive: true }, { value: '120', inclusive: true }],
      [{ value: '120', inclusive: false }, null],
    ]);
    expect(line.map((o) => o.market)).toEqual([expect.closeTo(0.4, 6), expect.closeTo(0.2, 6), expect.closeTo(0.3, 6), expect.closeTo(0.1, 6)]);
  });

  it("builds 'above' from the edge market: one YES leg on the market that resolves YES on the target", () => {
    // Outcomes 2 and 3 are exactly where P(>=110) resolves YES.
    const card = cardOf(run(spec('above', 2, null)));
    expect(card.spec).toEqual({ kind: 'above', from: 2, to: 3, quantity: 100 });
    expect(card.builds.map((b) => sides(b.legs))).toContainEqual([`yes:${GE110.ticker}`]);
    for (const b of card.builds) {
      for (const l of b.legs) expect(l).toMatchObject({ quantity: 100, price: null });
      expect(figuresOf(b).guaranteed).toBeGreaterThanOrEqual(0);
    }
    const yesBuild = card.builds.find((b) => sides(b.legs).join() === `yes:${GE110.ticker}`)!;
    // 100 at the 3000 ask: 300000 + (14700 + 100 + 10000).
    expect(figuresOf(yesBuild).cost).toBe(324_800);
    expect(card.cheapest).not.toBeNull();
    expect(card.cheapest).toBe(card.builds.indexOf(yesBuild));
  });

  it("builds an 'inside' range from a YES edge and a NO edge, with the pair's floor", () => {
    // Outcomes 1..2: YES (>100) and NO (>120) pay 2 there and 1 on the outer outcomes.
    const card = cardOf(run(spec('inside', 1, 2)));
    expect(card.spec).toEqual({ kind: 'inside', from: 1, to: 2, quantity: 100 });
    const pair = card.builds.find((b) => sides(b.legs).join() === `yes:${G100.ticker},no:${G120.ticker}`);
    expect(pair).toBeDefined();
    const f = figuresOf(pair!);
    expect(f.guaranteed).toBe(1_000_000);
    expect(f.net).toBe(f.cost - 1_000_000);
    // The run narrows from its less likely end (outcome 1 holds 20% and outcome 2 30%): outcome 1 goes.
    expect(card.narrowing!.map((s) => [s.from, s.to])).toEqual([[2, 2]]);
    expect(card.narrowing![0]!.figures.kind).toBe('value');
  });

  it('builds every kind of card with the owner and the market views as figures', () => {
    const r = run(spec('above', 1, null), spec('below', null, 1), spec('outside', 1, 2), spec('not', 2, null));
    for (const i of [0, 1, 2, 3]) {
      const card = cardOf(r, i);
      expect(card.builds.length).toBeGreaterThan(0);
      for (const b of card.builds) {
        const f = figuresOf(b);
        expect(f.market.kind).toBe('value');
        expect(f.mine.kind).toBe('value');
      }
    }
  });
});

// ---- Through the payoff view ------------------------------------------------------------------------------------------------

describe('buildPayoffView: the cards need no legs', () => {
  it('carries the cards for a supported event with specs and no legs, while the figures say no-legs', () => {
    const view = buildPayoffView({
      eventTicker: 'KXSYNB',
      eventState: 'ready',
      context: bracketContext(),
      legs: [],
      presets: [spec('above', 1, null), spec('not', null, null, 50)],
      interestRate: 0.035,
      settingsRead: true,
    });
    expect(view.figures).toEqual({ kind: 'withheld', reason: 'no-legs' });
    expect(view.presets).not.toBeNull();
    const cards = presetsOf(view.presets!).cards;
    expect(cards).toHaveLength(2);
    expect(cardOf(view.presets!, 0).spec).toEqual({ kind: 'above', from: 1, to: 2, quantity: 100 });
    expect(cardOf(view.presets!, 1).spec).toMatchObject({ kind: 'not', quantity: 50 });
    expect(cardOf(view.presets!, 1).builds.every((b) => b.legs.every((l) => l.quantity === 50))).toBe(true);
  });
});

// ---- Ladder builds ----------------------------------------------------------------------------------------------------

describe('buildPresets: a ladder build is priced on its own markets', () => {
  const G100: Strike = { ticker: 'KXSYNT-G100', strikeType: 'greater', floorStrike: '100', capStrike: null };
  const GE110: Strike = { ticker: 'KXSYNT-GE110', strikeType: 'greater_or_equal', floorStrike: '110', capStrike: null };
  const G120: Strike = { ticker: 'KXSYNT-G120', strikeType: 'greater', floorStrike: '120', capStrike: null };
  const LADDER = [G100, GE110, G120];
  const prices: Record<string, number> = { [G100.ticker]: 6000, [GE110.ticker]: 4000, [G120.ticker]: 1000 };
  const ladder = thresholdView({
    rows: ROWS,
    mutuallyExclusive: false,
    skipped: 0,
    markets: LADDER.map((s) => ({ ...s, customStrike: null, unreadable: [], payout: PAYS, quote: quoteAt(prices[s.ticker]!) })),
  });
  if (ladder === null || ladder.distribution.kind !== 'value') throw new Error('expected a distribution');

  const context: PayoffContext = {
    eventTicker: 'KXSYNT',
    mutuallyExclusive: false,
    proof: { kind: 'not-proven', reason: 'not-mutually-exclusive' },
    markets: new Map<string, CtxMarket>([
      [G100.ticker, ctxMarket(G100, [{ price: 4000, qty: 100 }], [{ price: 3800, qty: 150 }])],
      [GE110.ticker, ctxMarket(GE110, [{ price: 3000, qty: 100 }], [{ price: 2800, qty: 150 }])],
      [G120.ticker, ctxMarket(G120, [{ price: 1000, qty: 100 }], [{ price: 900, qty: 150 }])],
    ]),
    order: LADDER.map((s) => s.ticker),
    fee: FEE,
    fair: null,
    distribution: ladder.distribution,
    // The owner has a value on only the strike the build uses.
    owner: new Map([[GE110.ticker, 300]]),
    ownerState: 'ready',
    holdsAny: true,
    now: NOW,
  };

  it("shows the owner's odds on a build whose own strikes have values, and its figures equal the payoff view's for the same legs", () => {
    const card = cardOf(buildPresets(context, 'threshold', [spec('above', 2, null)]));
    const build = card.builds.find((b) => sides(b.legs).join() === `yes:${GE110.ticker}`)!;
    const f = figuresOf(build);
    expect(f.mine.kind).toBe('value');
    // A build on strikes the owner has no value for still has none: 'inside' 1 to 2 has the pair on the two outer strikes.
    const pair = cardOf(buildPresets(context, 'threshold', [spec('inside', 1, 2)])).builds.find((b) => sides(b.legs).join() === `yes:${G100.ticker},no:${G120.ticker}`);
    expect(pair).toBeDefined();
    expect(figuresOf(pair!).mine).toEqual({ kind: 'withheld', reason: 'no-probability' });

    const view = buildPayoffView({ eventTicker: 'KXSYNT', eventState: 'ready', context, legs: build.legs, presets: [], interestRate: 0.035, settingsRead: true });
    if (view.figures.kind !== 'value') throw new Error(`view withheld: ${view.figures.reason}`);
    const v = view.figures.value;
    expect(f.cost).toBe(v.cost);
    expect(f.maxProfit).toBe(v.maxProfit);
    expect(f.maxLoss).toBe(v.maxLoss);
    if (f.market.kind !== 'value' || v.market.kind !== 'value' || f.mine.kind !== 'value' || v.mine.kind !== 'value') throw new Error('expected both views');
    expect(f.market.value).toEqual({ pProfit: v.market.value.pProfit, expected: v.market.value.expected, total: v.market.value.total });
    expect(f.mine.value).toEqual({ pProfit: v.mine.value.pProfit, expected: v.mine.value.expected, total: v.mine.value.total });
  });
});

describe('buildPresets: a build with too many legs', () => {
  // 42 bracket markets: the NO build of a one-outcome target holds the other 41, above MAX_PAYOFF_LEGS (40).
  const strikes: Strike[] = [
    { ticker: 'KXSYNW-M00', strikeType: 'less', floorStrike: null, capStrike: '0' },
    ...Array.from({ length: 40 }, (_, i): Strike => ({ ticker: `KXSYNW-M${String(i + 1).padStart(2, '0')}`, strikeType: 'between', floorStrike: String(i), capStrike: String(i + 1) })),
    { ticker: 'KXSYNW-M41', strikeType: 'greater', floorStrike: '40', capStrike: null },
  ];
  const proof: ProofResult = { kind: 'proven', checked: strikes.map((s) => s.ticker), readAt: NOW - 10, keys: keysOf(strikes) };
  const markets = new Map<string, CtxMarket>(strikes.map((s) => [s.ticker, ctxMarket(s, [{ price: 2000, qty: 200 }], [{ price: 1900, qty: 200 }])]));
  const context = bracketContext({ proof, markets, order: strikes.map((s) => s.ticker), fair: { kind: 'withheld', reason: 'out-of-date' }, owner: new Map() });

  it('lists it with its figures withheld, no leg named, and never marks it cheapest', () => {
    const card = cardOf(buildPresets(context, 'bracket', [spec('inside', 5, 5)]));
    expect(card.builds).toHaveLength(2);
    expect(card.builds[0]!.legs).toHaveLength(1);
    expect(card.builds[1]!.legs.length).toBeGreaterThan(40);
    expect(card.builds[1]!.legs.every((l) => l.side === 'no')).toBe(true);
    expect(card.builds[1]!.figures).toEqual({ kind: 'withheld', reason: 'too-many-legs' });
    expect(card.builds[1]!.refusedLeg).toBeNull();
    expect(card.builds[0]!.figures.kind).toBe('value');
    expect(card.cheapest).toBe(0);
  });
});

// ---- The checks -----------------------------------------------------------------------------------

function makeLadder(over: Partial<PayoffContext> = {}): PayoffContext {
  const g100: Strike = { ticker: 'KXSYNT-G100', strikeType: 'greater', floorStrike: '100', capStrike: null };
  const ge110: Strike = { ticker: 'KXSYNT-GE110', strikeType: 'greater_or_equal', floorStrike: '110', capStrike: null };
  const g120: Strike = { ticker: 'KXSYNT-G120', strikeType: 'greater', floorStrike: '120', capStrike: null };
  const ladder = [g100, ge110, g120];
  const prices: Record<string, number> = { [g100.ticker]: 6000, [ge110.ticker]: 4000, [g120.ticker]: 1000 };
  const view = thresholdView({
    rows: ROWS,
    mutuallyExclusive: false,
    skipped: 0,
    markets: ladder.map((s) => ({ ...s, customStrike: null, unreadable: [], payout: PAYS, quote: quoteAt(prices[s.ticker]!) })),
  });
  if (view === null || view.distribution.kind !== 'value') throw new Error('expected a distribution');
  return {
    eventTicker: 'KXSYNT',
    mutuallyExclusive: false,
    proof: { kind: 'not-proven', reason: 'not-mutually-exclusive' },
    markets: new Map<string, CtxMarket>([
      [g100.ticker, ctxMarket(g100, [{ price: 4000, qty: 100 }], [{ price: 3800, qty: 150 }])],
      [ge110.ticker, ctxMarket(ge110, [{ price: 3000, qty: 100 }], [{ price: 2800, qty: 150 }])],
      [g120.ticker, ctxMarket(g120, [{ price: 1000, qty: 100 }], [{ price: 900, qty: 150 }])],
    ]),
    order: ladder.map((s) => s.ticker),
    fee: FEE,
    fair: null,
    distribution: view.distribution,
    // The owner has a value on the two outer strikes only, so only a build that uses those alone has the owner's odds.
    owner: new Map([['KXSYNT-G100', 700], ['KXSYNT-G120', 100]]),
    ownerState: 'ready',
    holdsAny: true,
    now: NOW,
    ...over,
  };
}

describe('buildPresets: what a card is checked against', () => {
  const T = T71.ticker;

  it("does not list a candidate build that does not pay the target's shape", () => {
    // YES on T71 pays on the lowest outcome only; the target 'above 1' is the two others.
    // (A size no other test uses: the builds of a target are kept across calls, so the mock is only asked the first time.)
    hooks.extra = () => [[{ ticker: T, side: 'yes', quantity: 99 }]];
    const card = cardOf(buildPresets(bracketContext(), 'bracket', [spec('above', 1, null, 99)]));
    expect(card.builds.map((b) => sides(b.legs))).toEqual([[`yes:${B71.ticker}`, `yes:${T72.ticker}`], [`no:${T}`]]);
    expect(card.cheapest).toBe(1);
    // The narrowing's step is made of builds that pass the check as well.
    expect(card.narrowing!.every((step) => step.figures.kind === 'value')).toBe(true);
  });

  it('marks the first of two builds of the same net as the cheapest', () => {
    // The mock repeats the NO build under its own legs: two priced builds with the same cost, floor and net.
    hooks.extra = (real) => (real.length === 2 ? [real[1]!.map((l) => ({ ...l }))] : []);
    const card = cardOf(buildPresets(bracketContext(), 'bracket', [spec('above', 1, null, 98)]));
    expect(card.builds).toHaveLength(3);
    expect(figuresOf(card.builds[2]!).net).toBe(figuresOf(card.builds[1]!).net);
    expect(figuresOf(card.builds[1]!).net).toBeLessThan(figuresOf(card.builds[0]!).net);
    expect(card.cheapest).toBe(1);
  });

  it("follows the market's view for the defaults and the narrowing, whatever the owner's values rank", () => {
    // The market ranks the outcomes 25%, 45%, 30%; the owner 70%, 10%, 20%.
    const owner = new Map([[T, 700], [B71.ticker, 100], [T72.ticker, 200]]);
    const run = (...specs: PayoffPresetSpec[]) => buildPresets(bracketContext({ owner }), 'bracket', specs);
    expect(cardOf(run(spec('above', null, null))).spec).toMatchObject({ from: 2, to: 2 });
    expect(cardOf(run(spec('below', null, null))).spec).toMatchObject({ from: 0, to: 1 });
    expect(cardOf(run(spec('not', null, null))).spec).toMatchObject({ from: 1, to: 1 });
    // Outcomes 1..2 hold 45% and 30% by the market (the owner's 10% and 20%): outcome 2 goes, not outcome 1.
    expect(cardOf(run(spec('above', 1, null))).narrowing!.map((s) => [s.from, s.to])).toEqual([[1, 1]]);
    expect(cardOf(run(spec('inside', 0, 1))).narrowing!.map((s) => [s.from, s.to])).toEqual([[1, 1]]);
    // The owner's view is still the owner's, in the builds' odds.
    const f = figuresOf(cardOf(run(spec('above', 1, null))).builds[1]!);
    if (f.mine.kind !== 'value') throw new Error('expected the owner view');
    expect(f.mine.value.pProfit).toBeCloseTo(0.3, 9);
  });

  it('does not narrow a run of one outcome', () => {
    const run = (s: PayoffPresetSpec) => cardOf(buildPresets(bracketContext(), 'bracket', [s]));
    expect(run(spec('above', 2, null)).narrowing).toBeNull();
    expect(run(spec('below', null, 0)).narrowing).toBeNull();
    expect(run(spec('inside', 1, 1)).narrowing).toBeNull();
  });

  it('withholds the line of an event that reports itself mutually exclusive but has no proof, as the line does', () => {
    expect(buildPresets(makeLadder({ mutuallyExclusive: true }), 'threshold', [spec('above', 2, null)])).toEqual({ kind: 'withheld', reason: 'not-proven' });
  });
});

describe('buildPresets: a ladder build is priced like the same legs in the payoff view', () => {
  const context = makeLadder();

  it("for every build of several cards, with the owner's odds only on a build whose own strikes have values", () => {
    const result = buildPresets(context, 'threshold', [spec('above', 2, null), spec('inside', 1, 2), spec('below', null, 0), spec('outside', 1, 2)]);
    let owned = 0;
    let unowned = 0;
    for (const i of [0, 1, 2, 3]) {
      const card = cardOf(result, i);
      for (const b of card.builds) {
        const f = figuresOf(b);
        const view = buildPayoffView({ eventTicker: 'KXSYNT', eventState: 'ready', context, legs: b.legs, presets: [], interestRate: 0.035, settingsRead: true });
        if (view.figures.kind !== 'value') throw new Error(`view withheld: ${view.figures.reason}`);
        const v = view.figures.value;
        expect([f.cost, f.maxProfit, f.maxLoss]).toEqual([v.cost, v.maxProfit, v.maxLoss]);
        expect(f.market).toEqual(v.market.kind === 'value' ? { kind: 'value', value: { pProfit: v.market.value.pProfit, expected: v.market.value.expected, total: v.market.value.total } } : v.market);
        expect(f.mine).toEqual(v.mine.kind === 'value' ? { kind: 'value', value: { pProfit: v.mine.value.pProfit, expected: v.mine.value.expected, total: v.mine.value.total } } : v.mine);
        if (f.mine.kind === 'value') owned++;
        else unowned++;
      }
    }
    // The pair on the two outer strikes has the owner's odds; a build on the middle strike has none.
    expect(owned).toBeGreaterThan(0);
    expect(unowned).toBeGreaterThan(0);
  });

  it("gives the owner's odds to a build on the strikes the owner values and not to one on another", () => {
    const inside = cardOf(buildPresets(context, 'threshold', [spec('inside', 1, 2)]));
    const pair = inside.builds.find((b) => sides(b.legs).join() === `yes:KXSYNT-G100,no:KXSYNT-G120`)!;
    expect(figuresOf(pair).mine.kind).toBe('value');
    const above = cardOf(buildPresets(context, 'threshold', [spec('above', 2, null)]));
    const single = above.builds.find((b) => sides(b.legs).join() === 'yes:KXSYNT-GE110')!;
    expect(figuresOf(single).mine).toEqual({ kind: 'withheld', reason: 'no-probability' });
  });
});

describe('buildPresets: the builds are kept across calls, and the cache holds no prices', () => {
  const above1 = [spec('above', 1, null)];
  const cardOfNew = (c: PayoffContext, specs: PayoffPresetSpec[] = above1, kind: 'bracket' | 'threshold' = 'bracket') => cardOf(buildPresets(c, kind, specs));
  /** The bracket event's ranges under other tickers (`KXSYNB` to `KXSYN` + `tag`): another line. */
  const renamedContext = (tag: string): PayoffContext => {
    const others = BRACKETS.map((s): Strike => ({ ...s, ticker: s.ticker.replace('KXSYNB', `KXSYN${tag}`) }));
    const proof: ProofResult = { kind: 'proven', checked: others.map((s) => s.ticker), readAt: NOW - 10, keys: keysOf(others) };
    const markets = new Map<string, CtxMarket>(others.map((s) => [s.ticker, ctxMarket(s, [{ price: 4000, qty: 200 }], [{ price: 3800, qty: 200 }])]));
    return bracketContext({ proof, markets, order: others.map((s) => s.ticker), fair: { kind: 'withheld', reason: 'out-of-date' }, owner: new Map() });
  };

  it("gives a second call's own prices", () => {
    cardOfNew(bracketContext());
    const markets = bracketMarkets();
    markets.set(T71.ticker, { ...markets.get(T71.ticker)!, book: { live: true, asks: [{ price: 4000, qty: 100 }], bids: [{ price: 3000, qty: 150 }] } });
    const context = bracketContext({ markets });
    const card = cardOfNew(context);
    for (const b of card.builds) expect(figuresOf(b).cost).toBe(costOf(context, b.legs));
    // The NO build on T71 now fills at 7000, not 6200.
    expect(figuresOf(card.builds[1]!).cost).toBeGreaterThan(646_592);
    // And a market view that is withheld on the second call is withheld, after one that was not.
    const withheld = cardOfNew(bracketContext({ fair: { kind: 'withheld', reason: 'out-of-date' } }));
    expect(figuresOf(withheld.builds[0]!).market).toEqual({ kind: 'withheld', reason: 'out-of-date' });
  });

  it("gives the builds of the call's own target, size and kind", () => {
    const context = bracketContext();
    expect(cardOfNew(context).builds.map((b) => sides(b.legs))).toEqual([[`yes:${B71.ticker}`, `yes:${T72.ticker}`], [`no:${T71.ticker}`]]);
    // Another target.
    expect(cardOfNew(context, [spec('above', 2, null)]).builds.map((b) => sides(b.legs))).toEqual([[`yes:${T72.ticker}`], [`no:${T71.ticker}`, `no:${B71.ticker}`]]);
    expect(cardOfNew(context, [spec('not', 2, null)]).builds.map((b) => sides(b.legs))).toEqual([[`yes:${T71.ticker}`, `yes:${B71.ticker}`], [`no:${T72.ticker}`]]);
    // Another size, and the first again.
    for (const l of cardOfNew(context, [spec('above', 1, null, 50)]).builds.flatMap((b) => b.legs)) expect(l.quantity).toBe(50);
    for (const l of cardOfNew(context).builds.flatMap((b) => b.legs)) expect(l.quantity).toBe(100);
    // Another kind on the same line: a ladder's candidates, which are not a bracket event's.
    const asLadder = cardOfNew(context, above1, 'threshold');
    expect(asLadder.builds.map((b) => sides(b.legs))).toEqual([[`no:${T71.ticker}`]]);
    expect(cardOfNew(context).builds).toHaveLength(2);
  });

  it("gives the builds of an event with the same ranges and other markets", () => {
    cardOfNew(bracketContext());
    const card = cardOfNew(renamedContext('C'));
    expect(card.builds.flatMap((b) => sides(b.legs)).every((l) => l.includes('KXSYNC'))).toBe(true);
    expect(card.builds).toHaveLength(2);
  });

  it("does not hand on the kept legs: changing a card's legs leaves the next call's", () => {
    const first = cardOfNew(bracketContext(), [spec('above', 1, null, 333)]);
    const snapshot = JSON.parse(JSON.stringify(first.builds.map((b) => b.legs))) as unknown;
    for (const b of first.builds) {
      b.legs[0]!.quantity = 1;
      b.legs[0]!.ticker = 'X';
      b.legs[0]!.price = 5;
      b.legs.push({ ticker: 'Y', side: 'yes', quantity: 1, price: null });
    }
    const second = cardOfNew(bracketContext(), [spec('above', 1, null, 333)]);
    expect(second.builds.map((b) => b.legs)).toEqual(snapshot);
  });

  it('works a target once, holds 10,000 of a line, clearing them all on the next, and keeps the 20 lines priced last', async () => {
    vi.resetModules();
    const { buildPresets: fresh } = await import('./payoff-presets');
    const worked = (quantity: number, context = bracketContext()): number => {
      const before = hooks.calls;
      fresh(context, 'bracket', [spec('not', 1, null, quantity)]);
      return hooks.calls - before;
    };
    for (let q = 1; q <= 10_000; q++) if (worked(q) !== 1) throw new Error(`size ${q} was not worked once`);
    // The 10,001st target finds the line full: every earlier one is cleared, not only the oldest, and the new one is kept.
    expect([worked(1), worked(10_000), worked(10_001), worked(1), worked(2), worked(10_000), worked(10_001)]).toEqual([0, 0, 1, 1, 1, 1, 0]);
    // Twenty other lines push the first out; one priced again (C) outlasts an older one that wasn't (D).
    const others = Array.from({ length: 20 }, (_, i) => renamedContext(String.fromCharCode(67 + i)));
    for (const c of others) expect(worked(1, c)).toBe(1);
    expect([worked(1, others[0]), worked(1), worked(1, others[2]), worked(1, others[1])]).toEqual([0, 1, 0, 1]);
  });
});

describe('buildPresets: the leg limit', () => {
  // `n` bracket markets: the NO build of a one-outcome target holds the other n - 1.
  function wide(n: number): PayoffContext {
    const strikes: Strike[] = [
      { ticker: 'KXSYNW-M00', strikeType: 'less', floorStrike: null, capStrike: '0' },
      ...Array.from({ length: n - 2 }, (_, i): Strike => ({ ticker: `KXSYNW-M${String(i + 1).padStart(2, '0')}`, strikeType: 'between', floorStrike: String(i), capStrike: String(i + 1) })),
      { ticker: `KXSYNW-M${String(n - 1)}`, strikeType: 'greater', floorStrike: String(n - 2), capStrike: null },
    ];
    const proof: ProofResult = { kind: 'proven', checked: strikes.map((s) => s.ticker), readAt: NOW - 10, keys: keysOf(strikes) };
    const markets = new Map<string, CtxMarket>(strikes.map((s) => [s.ticker, ctxMarket(s, [{ price: 2000, qty: 200 }], [{ price: 1900, qty: 200 }])]));
    return bracketContext({ proof, markets, order: strikes.map((s) => s.ticker), fair: { kind: 'withheld', reason: 'out-of-date' }, owner: new Map() });
  }

  it('prices a build of the most legs allowed', () => {
    const card = cardOf(buildPresets(wide(41), 'bracket', [spec('inside', 5, 5)]));
    expect(card.builds[1]!.legs).toHaveLength(40);
    expect(card.builds[1]!.figures.kind).toBe('value');
    expect(card.builds[1]!.refusedLeg).toBeNull();
    expect(card.cheapest).not.toBeNull();
  });
});

describe('buildPayoffView: the cards are the cards of buildPresets for the event\'s own kind', () => {
  const specs = [spec('above', 1, null, 4242), spec('inside', 0, 1, 4242)];
  const view = (context: PayoffContext) => buildPayoffView({ eventTicker: context.eventTicker, eventState: 'ready', context, legs: [], presets: specs, interestRate: 0.035, settingsRead: true });

  it('for a bracket event and for a ladder', () => {
    const bracket = bracketContext();
    expect(view(bracket).presets).toEqual(buildPresets(bracket, 'bracket', specs));
    const ladder = makeLadder();
    expect(view(ladder).presets).toEqual(buildPresets(ladder, 'threshold', specs));
    expect(cardOf(view(bracket).presets!, 0).builds).toHaveLength(2);
    expect(cardOf(view(ladder).presets!, 0).builds.length).toBeGreaterThan(0);
  });

  it('withholds only the cards, as input-invalid, when building them throws', () => {
    hooks.fail = true;
    const v = buildPayoffView({
      eventTicker: 'KXSYNB',
      eventState: 'ready',
      context: bracketContext(),
      legs: [{ ticker: T71.ticker, side: 'yes', quantity: 100, price: null }],
      presets: [spec('above', 1, null, 4243)],
      interestRate: 0.035,
      settingsRead: true,
    });
    expect(v.presets).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    expect(v.figures.kind).toBe('value');
  });
});
