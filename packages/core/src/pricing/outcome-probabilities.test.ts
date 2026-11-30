import { describe, expect, it } from 'vitest';
import { NOW, PAYS, ROWS, quoteAt } from './pricing-test-support';
import { fairProbabilities, type FairMethod, type FairProbabilities } from './fair';
import { marketOutcomeProbabilities } from './outcome-probabilities';
import { previewOutcomes, thresholdView, type Distribution, type Outcome, type PreviewMarket, type ThresholdInput, type ThresholdMarket } from './threshold';
import type { ProofResult, Valued } from './types';

// Invented values only. Prices in $0.0001 units. The fixtures come from the real fairProbabilities, thresholdView and
// previewOutcomes, so the shapes are the ones the panel will pass in.

const NOT_PROVEN: ProofResult = { kind: 'not-proven', reason: 'not-mutually-exclusive' };

function expectProbabilities(actual: OutcomeResult, expected: readonly number[]): void {
  if (actual.kind !== 'value') throw new Error(`expected values, got ${JSON.stringify(actual)}`);
  expect(actual.probabilities).toHaveLength(expected.length);
  actual.probabilities.forEach((p, i) => expect(p).toBeCloseTo(expected[i] ?? NaN, 9));
}
type OutcomeResult = ReturnType<typeof marketOutcomeProbabilities>;

function valueOf<T>(v: Valued<T>): T {
  if (v.kind !== 'value') throw new Error(`expected a value, got ${JSON.stringify(v)}`);
  return v.value;
}

// ---- A bracket event ------------------------------------------------------------------------------------------------

describe('marketOutcomeProbabilities on a bracket event', () => {
  // Three markets that cover the line, given out of order: the outcomes come ordered by range, so they are T71, B71, T72.
  const strikes = [
    { ticker: 'KXSYNB-B71', strikeType: 'between', floorStrike: '71', capStrike: '72', customStrike: null as string | null, unreadable: [] as string[], price: 4500 },
    { ticker: 'KXSYNB-T72', strikeType: 'greater', floorStrike: '72', capStrike: null, customStrike: null as string | null, unreadable: [] as string[], price: 3500 },
    { ticker: 'KXSYNB-T71', strikeType: 'less', floorStrike: null, capStrike: '71', customStrike: null as string | null, unreadable: [] as string[], price: 2500 },
  ];
  const proof: ProofResult = {
    kind: 'proven',
    checked: strikes.map((m) => m.ticker),
    readAt: NOW - 10,
    keys: strikes.map((m) => ({ ticker: m.ticker, strikeType: m.strikeType, floorStrike: m.floorStrike, capStrike: m.capStrike })),
  };
  const outcomes: Outcome[] = valueOf(
    previewOutcomes({
      proof,
      mutuallyExclusive: true,
      markets: strikes.map((m): PreviewMarket => ({ ticker: m.ticker, strikeType: m.strikeType, floorStrike: m.floorStrike, capStrike: m.capStrike, customStrike: m.customStrike, unreadable: m.unreadable, payout: PAYS })),
      eventMarkets: strikes,
    }),
  );
  const fair = (method: FairMethod): Valued<FairProbabilities> =>
    fairProbabilities({
      rows: ROWS,
      proof,
      markets: strikes.map((m) => ({ ticker: m.ticker, strikeType: m.strikeType, floorStrike: m.floorStrike, capStrike: m.capStrike, payout: PAYS, quote: quoteAt(m.price) })),
      method,
    });

  it('gives each outcome its own market\'s fair YES probability by the event\'s method, whatever order the markets came in', () => {
    expect(outcomes.map((o) => o.yes)).toEqual([['KXSYNB-T71'], ['KXSYNB-B71'], ['KXSYNB-T72']]);
    for (const method of ['power', 'multiplicative', 'shin'] as const) {
      const f = valueOf(fair(method));
      const yesOf = (ticker: string): number => f.markets.find((m) => m.ticker === ticker)!.yes;
      const result = marketOutcomeProbabilities({ outcomes, fair: { kind: 'value', value: f }, distribution: null });
      expect(result).toMatchObject({ kind: 'value', source: 'fair', method });
      expectProbabilities(result, [yesOf('KXSYNB-T71'), yesOf('KXSYNB-B71'), yesOf('KXSYNB-T72')]);
    }
  });

  it('uses the power method\'s probabilities under worst-case, and says power', () => {
    const worst = valueOf(fair('worst-case'));
    const power = valueOf(fair('power'));
    const powerOf = (ticker: string): number => power.markets.find((m) => m.ticker === ticker)!.yes;
    // The precondition: worst-case's own YES values differ from the power method's, so the test can tell them apart.
    expect(worst.markets.some((m) => Math.abs(m.yes - powerOf(m.ticker)) > 1e-9)).toBe(true);
    const result = marketOutcomeProbabilities({ outcomes, fair: { kind: 'value', value: worst }, distribution: null });
    expect(result).toMatchObject({ kind: 'value', source: 'fair', method: 'power' });
    expectProbabilities(result, [powerOf('KXSYNB-T71'), powerOf('KXSYNB-B71'), powerOf('KXSYNB-T72')]);
    if (result.kind === 'value') expect(result.probabilities.reduce((s, p) => s + p, 0)).toBeCloseTo(1, 9);
  });

  it('is invalid when an outcome is not exactly one market, or its market is not among the fair numbers', () => {
    const f = fair('power');
    const merged: Outcome[] = [{ range: outcomes[0]!.range, yes: ['KXSYNB-T71', 'KXSYNB-B71'] }];
    expect(marketOutcomeProbabilities({ outcomes: merged, fair: f, distribution: null })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    const none: Outcome[] = [{ range: outcomes[0]!.range, yes: [] }];
    expect(marketOutcomeProbabilities({ outcomes: none, fair: f, distribution: null })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    const stranger: Outcome[] = [{ range: outcomes[0]!.range, yes: ['KXSYNB-OTHER'] }];
    expect(marketOutcomeProbabilities({ outcomes: stranger, fair: f, distribution: null })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('says it is not adjusted on a bracket event', () => {
    expect(marketOutcomeProbabilities({ outcomes, fair: fair('power'), distribution: null })).toMatchObject({ kind: 'value', adjusted: false });
  });

  it('is invalid when a probability is not a number, in the market\'s own values and in the power method\'s under worst-case', () => {
    const f = valueOf(fair('power'));
    const broken = { ...f, markets: f.markets.map((m, i) => (i === 1 ? { ...m, yes: Number.NaN } : m)) };
    expect(marketOutcomeProbabilities({ outcomes, fair: { kind: 'value', value: broken }, distribution: null })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    const w = valueOf(fair('worst-case'));
    const brokenWorst = { ...w, methods: { ...w.methods, power: { ...w.methods.power, probabilities: w.methods.power.probabilities.map((p, i) => (i === 1 ? Number.NaN : p)) } } };
    expect(marketOutcomeProbabilities({ outcomes, fair: { kind: 'value', value: brokenWorst }, distribution: null })).toEqual({ kind: 'withheld', reason: 'input-invalid' });
  });

  it('reads the fair numbers first when both inputs are given', () => {
    const distribution = thresholdView({
      rows: ROWS,
      mutuallyExclusive: false,
      skipped: 0,
      markets: [{ ticker: 'KXSYNB-G1', strikeType: 'greater', floorStrike: '71', capStrike: null, customStrike: null, unreadable: [], payout: PAYS, quote: quoteAt(5000) }],
    })!.distribution;
    expect(distribution.kind).toBe('value');
    expect(marketOutcomeProbabilities({ outcomes, fair: fair('power'), distribution })).toMatchObject({ kind: 'value', source: 'fair', method: 'power' });
  });

  it('passes on the reason the fair numbers are withheld', () => {
    const old = fairProbabilities({
      rows: { ...ROWS, eventReadAt: NOW - 7200 },
      proof,
      markets: strikes.map((m) => ({ ticker: m.ticker, strikeType: m.strikeType, floorStrike: m.floorStrike, capStrike: m.capStrike, payout: PAYS, quote: quoteAt(m.price) })),
      method: 'power',
    });
    expect(old).toEqual({ kind: 'withheld', reason: 'out-of-date' });
    expect(marketOutcomeProbabilities({ outcomes, fair: old, distribution: null })).toEqual({ kind: 'withheld', reason: 'out-of-date' });
  });
});

// ---- A threshold event ----------------------------------------------------------------------------------------------

describe('marketOutcomeProbabilities on a threshold event', () => {
  const strike = (strikeType: 'greater' | 'greater_or_equal', bound: string) => ({
    ticker: `KXSYNT-${strikeType === 'greater' ? 'G' : 'GE'}${bound}`,
    strikeType,
    floorStrike: bound,
    capStrike: null,
    customStrike: null as string | null, unreadable: [] as string[],
  });
  const g100 = strike('greater', '100');
  const g105 = strike('greater', '105');
  const g110 = strike('greater', '110');
  const ge110 = strike('greater_or_equal', '110');
  const g120 = strike('greater', '120');

  /** The ladder's distribution, from each market's price (the probability that the measure is above its strike). */
  function ladder(markets: Array<[ReturnType<typeof strike>, number]>, extra: Partial<ThresholdInput> = {}): Valued<Distribution> {
    const view = thresholdView({
      rows: ROWS,
      mutuallyExclusive: false,
      skipped: 0,
      markets: markets.map(([m, price]): ThresholdMarket => ({ ...m, payout: PAYS, quote: quoteAt(price) })),
      ...extra,
    });
    if (view === null) throw new Error('not a threshold event');
    return view.distribution;
  }

  /** The outcomes the preview's markets cut the line into, judged against the whole event. */
  function preview(picked: Array<ReturnType<typeof strike>>, event: Array<ReturnType<typeof strike>>): Outcome[] {
    return valueOf(previewOutcomes({ proof: NOT_PROVEN, mutuallyExclusive: false, markets: picked.map((m): PreviewMarket => ({ ...m, payout: PAYS })), eventMarkets: event }));
  }

  it('gives a ladder\'s outcomes the bins one to one, labelled as reference prices', () => {
    const distribution = ladder([[g100, 9000], [g110, 6000], [g120, 2000]]);
    const outcomes = preview([g100, g110, g120], [g100, g110, g120]);
    expect(outcomes).toHaveLength(4);
    const result = marketOutcomeProbabilities({ outcomes, fair: null, distribution });
    expect(result).toMatchObject({ kind: 'value', source: 'reference', method: null });
    expectProbabilities(result, [0.1, 0.3, 0.4, 0.2]);
  });

  it('adds the bins an outcome merges when the preview has only some of the ladder\'s markets', () => {
    const distribution = ladder([[g100, 9000], [g110, 6000], [g120, 2000]]);
    const outcomes = preview([g100, g120], [g100, g110, g120]);
    expect(outcomes).toHaveLength(3);
    expectProbabilities(marketOutcomeProbabilities({ outcomes, fair: null, distribution }), [0.1, 0.7, 0.2]);
    // One market alone: everything at or below its strike, and everything above it.
    expectProbabilities(marketOutcomeProbabilities({ outcomes: preview([g110], [g100, g110, g120]), fair: null, distribution }), [0.4, 0.6]);
  });

  it('gives a point outcome {X}, between the markets "at least X" and "above X", its own bin', () => {
    const distribution = ladder([[g100, 9000], [ge110, 6000], [g110, 5500], [g120, 2000]]);
    const outcomes = preview([ge110, g110], [g100, ge110, g110, g120]);
    expect(outcomes.map((o) => o.range)).toEqual([
      { lower: null, upper: { value: '110', inclusive: false } },
      { lower: { value: '110', inclusive: true }, upper: { value: '110', inclusive: true } },
      { lower: { value: '110', inclusive: false }, upper: null },
    ]);
    expectProbabilities(marketOutcomeProbabilities({ outcomes, fair: null, distribution }), [0.4, 0.05, 0.55]);
    // A preview that also takes the 100 market merges the lower bins but still isolates the point.
    expectProbabilities(marketOutcomeProbabilities({ outcomes: preview([g100, ge110, g110], [g100, ge110, g110, g120]), fair: null, distribution }), [0.1, 0.3, 0.05, 0.55]);
  });

  it('compares ends exactly, so bounds written differently but equal still line up', () => {
    const distribution = ladder([[g100, 9000], [g110, 6000]]);
    const outcomes: Outcome[] = [
      { range: { lower: null, upper: { value: '100.0', inclusive: true } }, yes: [] },
      { range: { lower: { value: '100.00', inclusive: false }, upper: null }, yes: [g100.ticker] },
    ];
    expectProbabilities(marketOutcomeProbabilities({ outcomes, fair: null, distribution }), [0.1, 0.9]);
  });

  it('withholds an outcome that a bin straddles (a preview market the distribution does not have)', () => {
    // The preview has a 105 strike that is not in the ladder, so its pieces cut the (100, 110] bin in two.
    const distribution = ladder([[g100, 9000], [g110, 6000]]);
    const outcomes = preview([g100, g105, g110], [g100, g105, g110]);
    expect(marketOutcomeProbabilities({ outcomes, fair: null, distribution })).toEqual({ kind: 'withheld', reason: 'bounds-unknown' });
  });

  it('withholds when an end is not an exact decimal', () => {
    const distribution = ladder([[g100, 9000], [g110, 6000]]);
    const outcomes: Outcome[] = [{ range: { lower: null, upper: { value: 'abc', inclusive: true } }, yes: [] }];
    expect(marketOutcomeProbabilities({ outcomes, fair: null, distribution })).toEqual({ kind: 'withheld', reason: 'bounds-unknown' });
  });

  it('carries the distribution\'s adjusted flag: true when the fit changed a price, false when it did not', () => {
    // A higher strike priced above a lower one is out of order, so the fit pools them.
    const messy = ladder([[g100, 5000], [g110, 6000], [g120, 2000]]);
    expect(valueOf(messy).adjusted).toBe(true);
    const outcomes = preview([g100, g110, g120], [g100, g110, g120]);
    expect(marketOutcomeProbabilities({ outcomes, fair: null, distribution: messy })).toMatchObject({ kind: 'value', source: 'reference', adjusted: true });
    const clean = ladder([[g100, 9000], [g110, 6000], [g120, 2000]]);
    expect(valueOf(clean).adjusted).toBe(false);
    expect(marketOutcomeProbabilities({ outcomes, fair: null, distribution: clean })).toMatchObject({ kind: 'value', adjusted: false });
  });

  it('works on a "below" ladder', () => {
    const below = (bound: string) => ({
      ticker: `KXSYNL-L${bound}`,
      strikeType: 'less' as const,
      floorStrike: null,
      capStrike: bound,
      customStrike: null as string | null, unreadable: [] as string[],
    });
    const l100 = below('100');
    const l110 = below('110');
    const l120 = below('120');
    const prices = [1000, 4000, 8000];
    const event = [l100, l110, l120];
    const view = thresholdView({
      rows: ROWS,
      mutuallyExclusive: false,
      skipped: 0,
      markets: event.map((m, i): ThresholdMarket => ({ ...m, payout: PAYS, quote: quoteAt(prices[i]!) })),
    });
    const distribution = view!.distribution;
    expect(valueOf(distribution).direction).toBe('below');
    const outcomesOf = (picked: typeof event) =>
      valueOf(previewOutcomes({ proof: NOT_PROVEN, mutuallyExclusive: false, markets: picked.map((m): PreviewMarket => ({ ...m, payout: PAYS })), eventMarkets: event }));
    expect(outcomesOf(event)).toHaveLength(4);
    expectProbabilities(marketOutcomeProbabilities({ outcomes: outcomesOf(event), fair: null, distribution }), [0.1, 0.3, 0.4, 0.2]);
    // A preview with one market merges the bins.
    expectProbabilities(marketOutcomeProbabilities({ outcomes: outcomesOf([l110]), fair: null, distribution }), [0.4, 0.6]);
  });

  // Hand-made outcomes against a real ladder's bins: (-inf, 100], (100, 110], (110, inf).
  const rng = (lower: [string, boolean] | null, upper: [string, boolean] | null) => ({
    lower: lower && { value: lower[0], inclusive: lower[1] },
    upper: upper && { value: upper[0], inclusive: upper[1] },
  });
  const BOUNDS_UNKNOWN = { kind: 'withheld', reason: 'bounds-unknown' };
  const threeBins = (): Valued<Distribution> => ladder([[g100, 9000], [g110, 6000]]);
  const run = (outcomes: Outcome[], distribution: Valued<Distribution> = threeBins()) => marketOutcomeProbabilities({ outcomes, fair: null, distribution });
  const outcomeOf = (range: ReturnType<typeof rng>): Outcome[] => [{ range, yes: [] }];

  it('withholds when a bin and an outcome end at the same value with opposite inclusivity while they overlap', () => {
    // The distribution from "greater" 100 and 110 against the outcomes of an "at least 100" preview.
    const ge100 = strike('greater_or_equal', '100');
    const atLeast = valueOf(previewOutcomes({ proof: NOT_PROVEN, mutuallyExclusive: false, markets: [{ ...ge100, payout: PAYS }], eventMarkets: [ge100] }));
    expect(atLeast.map((o) => o.range)).toEqual([rng(null, ['100', false]), rng(['100', true], null)]);
    expect(run(atLeast)).toEqual(BOUNDS_UNKNOWN);
  });

  it('withholds when a bin\'s inclusive end sits on an exclusive end of the outcome, at either end', () => {
    // Bin (-inf, 100] against the outcome (-inf, 100): its inclusive upper end is not inside the exclusive one.
    expect(run(outcomeOf(rng(null, ['100', false])))).toEqual(BOUNDS_UNKNOWN);
    // An "at least" ladder has bins (-inf, 100), [100, 110), [110, inf): the inclusive lower end of [100, 110) on the outcome (100, inf).
    const atLeast = ladder([[strike('greater_or_equal', '100'), 9000], [strike('greater_or_equal', '110'), 6000]]);
    expect(run(outcomeOf(rng(['100', false], null)), atLeast)).toEqual(BOUNDS_UNKNOWN);
    // The same bins on the outcome [100, inf) are inside.
    expectProbabilities(run(outcomeOf(rng(['100', true], null)), atLeast), [0.9]);
  });

  it('takes an equal end as inside when the outcome\'s end is at least as inclusive', () => {
    // Bin (100, 110] on the outcome (100, 110]; bin (-inf, 100] on the outcome (-inf, 100].
    expectProbabilities(run(outcomeOf(rng(['100', false], ['110', true]))), [0.3]);
    expectProbabilities(run(outcomeOf(rng(null, ['100', true]))), [0.1]);
    // An "at least" ladder's bin (-inf, 100) on the outcome (-inf, 100).
    const atLeast = ladder([[strike('greater_or_equal', '100'), 9000], [strike('greater_or_equal', '110'), 6000]]);
    expectProbabilities(run(outcomeOf(rng(null, ['100', false])), atLeast), [0.1]);
  });

  it('looks at the outcome\'s lower end and its upper end', () => {
    // The outcome starts at 105, inside the bin (100, 110]: only the lower end is violated.
    expect(run(outcomeOf(rng(['105', false], null)))).toEqual(BOUNDS_UNKNOWN);
    // The outcome ends at 105, inside the bin (100, 110]: only the upper end is violated.
    expect(run(outcomeOf(rng(null, ['105', true])))).toEqual(BOUNDS_UNKNOWN);
  });

  it('withholds a bin with no lower end, or no upper end, on an outcome that has one', () => {
    // Outcome (90, 100] meets the open bin (-inf, 100].
    expect(run(outcomeOf(rng(['90', false], ['100', true])))).toEqual(BOUNDS_UNKNOWN);
    // Outcome (100, 120] meets the open bin (110, inf), after the bin (100, 110] that lies inside it.
    expect(run(outcomeOf(rng(['100', false], ['120', true])))).toEqual(BOUNDS_UNKNOWN);
  });

  it('withholds when the lower end of an outcome, or either end of a bin, is not an exact decimal', () => {
    expect(run(outcomeOf(rng(['abc', true], null)))).toEqual(BOUNDS_UNKNOWN);
    const real = valueOf(threeBins());
    const withBin = (edit: (b: Distribution['bins'][number]) => Distribution['bins'][number]): Valued<Distribution> => ({
      kind: 'value',
      value: { ...real, bins: real.bins.map((b, i) => (i === 1 ? edit(b) : b)) },
    });
    const lowerBad = withBin((b) => ({ ...b, range: { ...b.range, lower: { value: 'abc', inclusive: false } } }));
    const upperBad = withBin((b) => ({ ...b, range: { ...b.range, upper: { value: 'abc', inclusive: true } } }));
    const everything = outcomeOf(rng(null, null));
    expect(run(everything, lowerBad)).toEqual(BOUNDS_UNKNOWN);
    expect(run(everything, upperBad)).toEqual(BOUNDS_UNKNOWN);
    expectProbabilities(run(everything), [1]);
  });

  it('adds nothing for a bin that holds no value, however its probability reads', () => {
    const real = valueOf(threeBins());
    const edited = (edit: (b: Distribution['bins'][number]) => Distribution['bins'][number]): Valued<Distribution> => ({
      kind: 'value',
      value: { ...real, bins: real.bins.map((b, i) => (i === 1 ? edit(b) : b)) },
    });
    const everything = outcomeOf(rng(null, null));
    const rest = real.bins[0]!.probability + real.bins[2]!.probability;
    expectProbabilities(run(everything, edited((b) => ({ ...b, empty: true, probability: 0.5 }))), [rest]);
    // An empty bin with an end that is not an exact decimal is skipped before it is parsed.
    expect(run(everything, edited((b) => ({ ...b, empty: true, range: { ...b.range, lower: { value: 'abc', inclusive: false } } }))).kind).toBe('value');
    // Real duplicate markets make an empty bin, which adds nothing.
    const twin = { ...strike('greater', '110'), ticker: 'KXSYNT-G110B' };
    const dup = ladder([[g100, 9000], [g110, 6000], [twin, 6000]]);
    expect(valueOf(dup).bins.some((b) => b.empty)).toBe(true);
    expectProbabilities(run(everything, dup), [1]);
  });

  it('passes on the reason the distribution is withheld', () => {
    const distribution = ladder([[g100, 9000], [g110, 6000]], { skipped: 1 });
    expect(distribution).toEqual({ kind: 'withheld', reason: 'skipped-markets' });
    const outcomes = preview([g100, g110], [g100, g110]);
    expect(marketOutcomeProbabilities({ outcomes, fair: null, distribution })).toEqual({ kind: 'withheld', reason: 'skipped-markets' });
  });
});

describe('marketOutcomeProbabilities with neither input', () => {
  it('is not proven', () => {
    expect(marketOutcomeProbabilities({ outcomes: [], fair: null, distribution: null })).toEqual({ kind: 'withheld', reason: 'not-proven' });
  });
});
