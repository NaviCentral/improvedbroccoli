import type { DistributionBin, TrackOutcome, TrackSnapshot, TrackSnapshotMarket } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { buildDistribution } from './distribution-model';
import { defaultHorizon, horizonsOf, locateOutcome, LOG_CLAMP_HIGH, LOG_CLAMP_LOW, marketProbability, pitBin, pitDraw, pitOf, trackRecord } from './track-record-model';

const bin = (lo: number | null, hi: number | null, p: number): DistributionBin => ({ lo, hi, p });
const HALVES = [bin(0, 10, 0.5), bin(10, 20, 0.5)]; // median 10, 16% at 3.2, 84% at 16.8, so a half width of 6.8

const mkt = (ticker: string, extra: Partial<TrackSnapshotMarket> = {}): TrackSnapshotMarket => ({ ticker, strikeLo: null, strikeHi: null, yesBid: null, yesAsk: null, probability: null, ...extra });

const snap = (eventTicker: string, extra: Partial<TrackSnapshot> = {}): TrackSnapshot => ({
  v: 1,
  eventTicker,
  seriesTicker: 'S',
  horizonSec: 3600,
  closeTs: 1000,
  takenTs: 900,
  requestedAtMs: 900_000,
  observed: true,
  notObservedReason: null,
  proof: { kind: 'proven' },
  method: 'power',
  markets: [],
  distribution: null,
  ...extra,
});

const out = (eventTicker: string, settledValue: number | null, results: Record<string, 'yes' | 'no' | null> = {}): TrackOutcome => ({
  eventTicker,
  settledValue,
  markets: Object.entries(results).map(([ticker, result]) => ({ ticker, result })),
});

const view = (snaps: TrackSnapshot[], outs: TrackOutcome[], h = 3600) => trackRecord(snaps, outs, h);

/**
 * The real shape of a bracket event: closed brackets that leave a gap between them (70 to 71, then 72 to 73), with an open tail at
 * each end. Kalshi's strikes for a whole-number temperature look like this.
 */
const BRACKET_BINS = [bin(null, 70, 0.1), bin(70, 71, 0.2), bin(72, 73, 0.4), bin(74, null, 0.3)];
const bracketMarkets = (): TrackSnapshotMarket[] => [
  mkt('LOW', { strikeLo: null, strikeHi: 70 }),
  mkt('B70', { strikeLo: 70, strikeHi: 71 }),
  mkt('B72', { strikeLo: 72, strikeHi: 73 }),
  mkt('HIGH', { strikeLo: 74, strikeHi: null }),
];
/** The results of the bracket event when `yes` settled yes and the rest no. */
const bracketResults = (yes: string | null): Record<string, 'yes' | 'no'> => Object.fromEntries(['LOW', 'B70', 'B72', 'HIGH'].map((t) => [t, t === yes ? 'yes' : 'no']));

/** A threshold ladder of "above X" markets at 70, 80 and 90, and its four bins (the lower tail, two closed bins, the upper tail). */
const LADDER_BINS = [bin(null, 70, 0.2), bin(70, 80, 0.3), bin(80, 90, 0.3), bin(90, null, 0.2)];
const ladderMarkets = (): TrackSnapshotMarket[] => [70, 80, 90].map((x) => mkt(`A${x}`, { strikeLo: x, strikeHi: null }));
const ladderResults = (yesAt: number[]): Record<string, 'yes' | 'no'> => Object.fromEntries([70, 80, 90].map((x) => [`A${x}`, yesAt.includes(x) ? 'yes' : 'no']));

describe('horizons', () => {
  it('lists those present, observed or not, largest first and once each', () => {
    const s = [snap('A', { horizonSec: 60 }), snap('B', { horizonSec: 86_400 }), snap('C', { horizonSec: 60, observed: false, notObservedReason: 'closed' }), snap('D', { horizonSec: 3600 })];
    expect(horizonsOf(s)).toEqual([86_400, 3600, 60]);
    expect(horizonsOf([])).toEqual([]);
  });

  it('defaults to the smallest one with an observed snapshot of a settled event', () => {
    const s = [
      snap('A', { horizonSec: 86_400 }),
      snap('A', { horizonSec: 3600 }),
      snap('A', { horizonSec: 60, observed: false, notObservedReason: 'read-failed' }), // not observed
      snap('B', { horizonSec: 30 }), // B has not settled
    ];
    expect(defaultHorizon(s, [out('A', 5)])).toBe(3600);
    expect(defaultHorizon(s, [out('A', 5), out('B', 7)])).toBe(30);
  });

  it('looks only at the snapshot the view would count, not at a duplicate it throws away', () => {
    // Event A at 60 seconds has two snapshots: an observed one for a close of 100, and a later close (200) that was not observed. The view
    // keeps only the later one, so a view at 60 is empty; the default must not open on it.
    const s = [
      snap('A', { horizonSec: 60, closeTs: 100 }),
      snap('A', { horizonSec: 60, closeTs: 200, observed: false, notObservedReason: 'closed', proof: null, method: null }),
      snap('A', { horizonSec: 3600, closeTs: 200 }),
    ];
    const outs = [out('A', 5)];
    expect(view(s, outs, 60).events).toEqual([]);
    expect(defaultHorizon(s, outs)).toBe(3600);
    // With another event whose own snapshot at 60 does count, 60 is still the answer.
    expect(defaultHorizon([...s, snap('B', { horizonSec: 60 })], [...outs, out('B', 5)])).toBe(60);
  });

  it('is null with nothing settled and observed, and for an empty series', () => {
    expect(defaultHorizon([], [])).toBeNull();
    expect(defaultHorizon([snap('A')], [])).toBeNull();
    expect(defaultHorizon([snap('A')], [out('A', null, { m: null })])).toBeNull(); // an outcome with no value and no result is not settled
    expect(defaultHorizon([snap('A', { observed: false, notObservedReason: 'closed' })], [out('A', 5)])).toBeNull();
  });
});

describe('the events', () => {
  it('give the range against the settled value, newest close first', () => {
    const v = view(
      [snap('OLD', { closeTs: 100, distribution: HALVES }), snap('NEW', { closeTs: 200, distribution: HALVES }), snap('TIE', { closeTs: 200, distribution: HALVES })],
      [out('OLD', 15), out('NEW', 18), out('TIE', 2)],
    );
    expect(v.events.map((e) => e.eventTicker)).toEqual(['NEW', 'TIE', 'OLD']);
    const old = v.events[2]!;
    expect(old.range!.median.value).toBeCloseTo(10);
    expect(old.range!.low.value).toBeCloseTo(3.2);
    expect(old.range!.high.value).toBeCloseTo(16.8);
    expect(old.settledValue).toBe(15);
    expect(old.inside68).toBe(true);
    expect(v.events[0]!.inside68).toBe(false); // 18 is above 16.8
    expect(v.events[1]!.inside68).toBe(false); // 2 is below 3.2
    expect(v.inside68).toEqual({ inside: 1, outside: 2, undetermined: 0 });
  });

  it('list an event with no distribution without a range, and one with no value without a verdict', () => {
    const v = view([snap('NODIST'), snap('NOVAL', { distribution: HALVES })], [out('NODIST', 5), out('NOVAL', null, { m: 'yes' })]);
    const nodist = v.events.find((e) => e.eventTicker === 'NODIST')!;
    expect(nodist.range).toBeNull();
    expect(nodist.inside68).toBeNull();
    const noval = v.events.find((e) => e.eventTicker === 'NOVAL')!;
    expect(noval.settledValue).toBeNull();
    expect(noval.range).not.toBeNull();
    expect(noval.inside68).toBeNull();
    expect(v.inside68).toEqual({ inside: 0, outside: 0, undetermined: 2 });
  });

  it('flag a quantile in an open tail, and say nothing for a value beyond that tail edge', () => {
    // 20% below 10: the 16% quantile is in the tail, at its edge, 10.
    const bins = [bin(null, 10, 0.2), bin(10, 20, 0.8)];
    const v = view([snap('T', { distribution: bins }), snap('U', { distribution: bins })], [out('T', 3), out('U', 15)]);
    const t = v.events.find((e) => e.eventTicker === 'T')!;
    expect(t.range!.low).toMatchObject({ value: 10, tail: 'below' });
    expect(t.inside68).toBeNull(); // 3 is below the edge: the true 16% point could be either side of it
    expect(v.events.find((e) => e.eventTicker === 'U')!.inside68).toBe(true);
  });

  it('tells a value outside when it is on the near side of a quantile that sits in the above tail', () => {
    // 10% below 10, 90% above: the 16% and the 84% quantiles are both in the tail, at its edge, 10, and the true ones are at or over it.
    const bins = [bin(0, 10, 0.1), bin(10, null, 0.9)];
    const v = view(
      [snap('UNDER', { distribution: bins }), snap('OVER', { distribution: bins }), snap('EDGE', { distribution: bins })],
      [out('UNDER', 5), out('OVER', 15), out('EDGE', 10)],
    );
    const at = (t: string) => v.events.find((e) => e.eventTicker === t)!;
    expect(at('UNDER').range!.low).toMatchObject({ value: 10, tail: 'above' });
    expect(at('UNDER').inside68).toBe(false); // under the edge: surely under the true 16% point
    expect(at('OVER').inside68).toBeNull(); // over the edge: could be either side of the true points
    expect(at('EDGE').inside68).toBeNull();
    expect(v.inside68).toEqual({ inside: 0, outside: 1, undetermined: 2 });
  });

  it('tells a value outside when it is on the near side of a quantile that sits in the below tail', () => {
    // The mirror: 90% below 10, 10% in 10 to 20. Both quantiles are in the lower tail, at its edge, and the true ones are at or under it.
    const bins = [bin(null, 10, 0.9), bin(10, 20, 0.1)];
    const v = view(
      [snap('UNDER', { distribution: bins }), snap('OVER', { distribution: bins }), snap('EDGE', { distribution: bins })],
      [out('UNDER', 5), out('OVER', 15), out('EDGE', 10)],
    );
    const at = (t: string) => v.events.find((e) => e.eventTicker === t)!;
    expect(at('OVER').range!.high).toMatchObject({ value: 10, tail: 'below' });
    expect(at('OVER').inside68).toBe(false); // over the edge: surely over the true 84% point
    expect(at('UNDER').inside68).toBeNull();
    expect(at('EDGE').inside68).toBeNull();
    expect(v.inside68).toEqual({ inside: 0, outside: 1, undetermined: 2 });
  });

  it('says a value is inside when the low quantile is closed and the high one is in the above tail, up to the tail edge', () => {
    // 50% in 0 to 10, 30% in 10 to 20, 20% above 20: the 16% point is 3.2 (closed), the 84% point is in the tail, at its edge, 20.
    const bins = [bin(0, 10, 0.5), bin(10, 20, 0.3), bin(20, null, 0.2)];
    const v = view(
      ['IN', 'EDGE', 'PAST', 'UNDER'].map((t) => snap(t, { distribution: bins })),
      [out('IN', 15), out('EDGE', 20), out('PAST', 25), out('UNDER', 2)],
    );
    const at = (t: string) => v.events.find((e) => e.eventTicker === t)!;
    expect(at('IN').range!.high).toMatchObject({ value: 20, tail: 'above' });
    expect(at('IN').range!.low.tail).toBeNull();
    expect(at('IN').inside68).toBe(true);
    expect(at('EDGE').inside68).toBe(true); // at the edge: surely not over the true 84% point
    expect(at('PAST').inside68).toBeNull(); // over the edge: could be either side
    expect(at('UNDER').inside68).toBe(false); // under the closed low quantile
  });

  it('says a value is inside when the high quantile is closed and the low one is in the below tail, from the tail edge', () => {
    // 20% below 10, 50% in 10 to 20, 30% in 20 to 30: the 16% point is in the tail, at its edge, 10; the 84% point is 24.67 (closed).
    const bins = [bin(null, 10, 0.2), bin(10, 20, 0.5), bin(20, 30, 0.3)];
    const v = view(
      ['IN', 'EDGE', 'UNDER', 'OVER'].map((t) => snap(t, { distribution: bins })),
      [out('IN', 15), out('EDGE', 10), out('UNDER', 5), out('OVER', 30)],
    );
    const at = (t: string) => v.events.find((e) => e.eventTicker === t)!;
    expect(at('IN').range!.low).toMatchObject({ value: 10, tail: 'below' });
    expect(at('IN').inside68).toBe(true);
    expect(at('EDGE').inside68).toBe(true); // at the edge: surely not under the true 16% point
    expect(at('UNDER').inside68).toBeNull(); // under the edge: could be either side
    expect(at('OVER').inside68).toBe(false); // over the closed high quantile
  });

  it('skip a bracket distribution with no shape as if there were none', () => {
    const v = view([snap('A', { distribution: [bin(null, null, 1)] })], [out('A', 5)]);
    expect(v.events[0]!.range).toBeNull();
    expect(v.counts.withDistribution).toBe(0);
  });
});

describe('the PIT', () => {
  const shape = (bins: DistributionBin[]) => buildDistribution(bins)!;
  const locate = (bins: DistributionBin[], markets: TrackSnapshotMarket[], results: Record<string, 'yes' | 'no' | null>) =>
    locateOutcome(shape(bins), markets, new Map(Object.entries(results)));

  it('is F(below the bracket) + u * p of the bracket whose market settled yes', () => {
    const located = locate(BRACKET_BINS, bracketMarkets(), bracketResults('B72'))!;
    expect(located.below).toBeCloseTo(0.3);
    expect(located.mass).toBeCloseTo(0.4);
    expect(pitOf(located, 0)).toBeCloseTo(0.3);
    expect(pitOf(located, 0.5)).toBeCloseTo(0.5);
    expect(pitOf(located, 1)).toBeCloseTo(0.7);
    // The open tails are brackets like any other.
    expect(locate(BRACKET_BINS, bracketMarkets(), bracketResults('LOW'))).toMatchObject({ mass: expect.closeTo(0.1) as number, below: 0 });
    expect(pitOf(locate(BRACKET_BINS, bracketMarkets(), bracketResults('HIGH'))!, 0.5)).toBeCloseTo(0.85);
  });

  it('places a value that settled on the top of a closed bracket in that bracket, not in the gap after it', () => {
    // 71 is the top of 70 to 71, and no bin of [lo, hi) holds it. The market that settled yes says where it landed.
    const v = view([snap('E', { markets: bracketMarkets(), distribution: BRACKET_BINS })], [out('E', 71, bracketResults('B70'))]);
    const pit = 0.1 + 0.2 * pitDraw('E', 3600); // within the 70 to 71 bracket's stretch, 0.1 up to 0.3
    expect(v.pit.count).toBe(1);
    expect(v.pit.bins[pitBin(pit)]).toBe(1);
    expect([1, 2]).toContain(pitBin(pit));
    // Placed by the value against the gap, F would have been 0.3 and the event would sit in the fourth bin.
    expect(v.pit.bins[3]).toBe(0);
  });

  it('locates a threshold ladder between the highest strike that settled yes and the lowest that settled no', () => {
    const at = (yesAt: number[]) => locate(LADDER_BINS, ladderMarkets(), ladderResults(yesAt));
    expect(at([70, 80])).toMatchObject({ mass: expect.closeTo(0.3) as number, below: expect.closeTo(0.5) as number }); // 80 to 90
    expect(at([])).toMatchObject({ below: 0, mass: expect.closeTo(0.2) as number }); // under 70
    expect(at([70, 80, 90])).toMatchObject({ below: expect.closeTo(0.8) as number, mass: expect.closeTo(0.2) as number }); // over 90
  });

  it('puts a ladder value that sits exactly on a strike by what the markets said', () => {
    // The value is exactly 80. With "greater than 80" it settled no at 80, so it is in 70 to 80; with "80 or more" it settled yes, so in 80 to 90.
    const strict = locate(LADDER_BINS, ladderMarkets(), ladderResults([70]))!;
    expect(strict).toMatchObject({ below: expect.closeTo(0.2) as number, mass: expect.closeTo(0.3) as number });
    const orMore = locate(LADDER_BINS, ladderMarkets(), ladderResults([70, 80]))!;
    expect(orMore.below).toBeCloseTo(0.5);
    const v = view([snap('L', { markets: ladderMarkets(), distribution: LADDER_BINS })], [out('L', 80, ladderResults([70]))]);
    expect(v.pit.count).toBe(1);
    expect(v.pit.bins[pitBin(0.2 + 0.3 * pitDraw('L', 3600))]).toBe(1);
    expect(v.log.mean).toBeCloseTo(-Math.log(0.3));
  });

  it('mirrors for a ladder of "below X" markets', () => {
    const markets = [70, 80, 90].map((x) => mkt(`B${x}`, { strikeLo: null, strikeHi: x }));
    // Below 80 and below 90 settled yes, below 70 no: the value is in 70 to 80.
    const located = locate(LADDER_BINS, markets, { B70: 'no', B80: 'yes', B90: 'yes' })!;
    expect(located.below).toBeCloseTo(0.2);
    expect(located.mass).toBeCloseTo(0.3);
  });

  it('mirrors for a ladder of "below X" markets with every one yes, and with every one no', () => {
    const markets = [70, 80, 90].map((x) => mkt(`B${x}`, { strikeLo: null, strikeHi: x }));
    const allYes = locate(LADDER_BINS, markets, { B70: 'yes', B80: 'yes', B90: 'yes' })!; // under 70
    expect(allYes.below).toBe(0);
    expect(allYes.mass).toBeCloseTo(0.2);
    const allNo = locate(LADDER_BINS, markets, { B70: 'no', B80: 'no', B90: 'no' })!; // over 90
    expect(allNo.below).toBeCloseTo(0.8);
    expect(allNo.mass).toBeCloseTo(0.2);
  });

  describe('a point bin', () => {
    // "below 71", "71 to 71" and "above 71": the point bin sits on the edge of both open tails and must not be taken into either.
    const POINT_BINS = [bin(null, 71, 0.3), bin(71, 71, 0.1), bin(71, null, 0.6)];
    const pointMarkets = (): TrackSnapshotMarket[] => [
      mkt('LESS', { strikeLo: null, strikeHi: 71 }),
      mkt('POINT', { strikeLo: 71, strikeHi: 71 }),
      mkt('MORE', { strikeLo: 71, strikeHi: null }),
    ];
    const resultsFor = (yes: string): Record<string, 'yes' | 'no'> => Object.fromEntries(['LESS', 'POINT', 'MORE'].map((t) => [t, t === yes ? 'yes' : 'no']));

    it('gives a bracket market its own bin by its exact bounds, not every bin inside its range', () => {
      const less = locate(POINT_BINS, pointMarkets(), resultsFor('LESS'))!;
      expect(less.below).toBe(0);
      expect(less.mass).toBeCloseTo(0.3);
      const point = locate(POINT_BINS, pointMarkets(), resultsFor('POINT'))!;
      expect(point.below).toBeCloseTo(0.3);
      expect(point.mass).toBeCloseTo(0.1);
      const more = locate(POINT_BINS, pointMarkets(), resultsFor('MORE'))!;
      expect(more.below).toBeCloseTo(0.4);
      expect(more.mass).toBeCloseTo(0.6);
    });

    // A mixed ladder: "100 or more" (0.75), "more than 100" (0.70) and "more than 110" (0.50), which the pricing spec turns into
    // 0.25 below 100, 0.05 at the point 100, 0.20 on (100, 110] and 0.50 above 110. The snapshot keeps only the strikes' numbers.
    const MIXED_BINS = [bin(null, 100, 0.25), bin(100, 100, 0.05), bin(100, 110, 0.2), bin(110, null, 0.5)];
    const mixedMarkets = (): TrackSnapshotMarket[] => [
      mkt('GE100', { strikeLo: 100, strikeHi: null }),
      mkt('GT100', { strikeLo: 100, strikeHi: null }),
      mkt('GT110', { strikeLo: 110, strikeHi: null }),
    ];
    const mixed = (r: Record<string, 'yes' | 'no'>, markets = mixedMarkets()) => locate(MIXED_BINS, markets, r);

    it('puts a value inside a mixed ladder\'s range on the range, not on the point bin below it', () => {
      const at105 = mixed({ GE100: 'yes', GT100: 'yes', GT110: 'no' })!;
      expect(at105.below).toBeCloseTo(0.3); // the 0.25 under 100 and the point's 0.05
      expect(at105.mass).toBeCloseTo(0.2);
    });

    it('puts a value of exactly the mixed strike on the point bin', () => {
      const at100 = mixed({ GE100: 'yes', GT100: 'no', GT110: 'no' })!;
      expect(at100.below).toBeCloseTo(0.25);
      expect(at100.mass).toBeCloseTo(0.05);
      // The same through the view: one event in the PIT and the log score, scored at the point's 0.05.
      const v = view([snap('P', { markets: mixedMarkets(), distribution: MIXED_BINS })], [out('P', 100, { GE100: 'yes', GT100: 'no', GT110: 'no' })]);
      expect(v.pit.count).toBe(1);
      expect(v.pit.bins[pitBin(0.25 + 0.05 * pitDraw('P', 3600))]).toBe(1);
      expect(v.log.mean).toBeCloseTo(-Math.log(0.05));
    });

    it('keeps the point bin out of the tails on either side of it, whatever the order of the markets', () => {
      const under = mixed({ GE100: 'no', GT100: 'no', GT110: 'no' })!; // below 100
      expect(under.below).toBe(0);
      expect(under.mass).toBeCloseTo(0.25);
      const over = mixed({ GE100: 'yes', GT100: 'yes', GT110: 'yes' })!; // above 110
      expect(over.below).toBeCloseTo(0.5);
      expect(over.mass).toBeCloseTo(0.5);
      const reversed = mixed({ GE100: 'yes', GT100: 'no', GT110: 'no' }, [...mixedMarkets()].reverse());
      expect(reversed).toEqual(mixed({ GE100: 'yes', GT100: 'no', GT110: 'no' }));
    });

    it('leaves out a ladder whose yes and no strikes meet where no point bin is', () => {
      // "above 80" settled yes and "above 80" settled no cannot both be; with no point bin at 80 there is nothing to place it in.
      expect(locate(LADDER_BINS, [...ladderMarkets(), mkt('A80b', { strikeLo: 80, strikeHi: null })], { ...ladderResults([70, 80]), A80b: 'no' })).toBeNull();
    });
  });

  it('leaves out an event whose results do not single out one bin, and counts it', () => {
    const none = locate(BRACKET_BINS, bracketMarkets(), bracketResults(null)); // nothing settled yes
    const two = locate(BRACKET_BINS, bracketMarkets(), { ...bracketResults('B70'), B72: 'yes' }); // two yes in a mutually exclusive event
    const unknown = locate(BRACKET_BINS, bracketMarkets(), { ...bracketResults('B70'), HIGH: null }); // an unknown result could be a second yes
    const contradiction = locate(LADDER_BINS, ladderMarkets(), ladderResults([90])); // above 90 yes, but above 70 no
    const unbounded = locate(BRACKET_BINS, [mkt('X'), mkt('Y', { strikeLo: 70, strikeHi: 71 })], { X: 'yes', Y: 'no' }); // the yes market has no bounds
    const noBin = locate(BRACKET_BINS, [mkt('Z', { strikeLo: 100, strikeHi: 101 }), mkt('Y', { strikeLo: 70, strikeHi: 71 })], { Z: 'yes', Y: 'no' }); // no bin of the distribution is there
    for (const located of [none, two, unknown, contradiction, unbounded, noBin]) expect(located).toBeNull();

    const v = view(
      [
        snap('OK', { markets: bracketMarkets(), distribution: BRACKET_BINS }),
        snap('NONE', { markets: bracketMarkets(), distribution: BRACKET_BINS }),
        snap('NODIST', { markets: bracketMarkets() }), // no distribution: not counted as unlocated, it never had one
      ],
      [out('OK', 71, bracketResults('B70')), out('NONE', 71, bracketResults(null)), out('NODIST', 71, bracketResults('B70'))],
    );
    expect(v.pit.count).toBe(1);
    expect(v.pit.unlocated).toBe(1);
    expect(v.log.count).toBe(1);
    expect(v.log.skipped).toBe(2);
  });

  describe('a bin that straddles the edge of a ladder\'s region', () => {
    // The bins are cut at 70 and 100, not at the 80 the second market sits on, so the 75 to 100 bin lies across the region's upper edge.
    const CUT_ELSEWHERE = [bin(null, 70, 0.1), bin(70, 75, 0.2), bin(75, 100, 0.3), bin(100, null, 0.4)];
    const twoMarkets = (): TrackSnapshotMarket[] => [70, 80].map((x) => mkt(`A${x}`, { strikeLo: x, strikeHi: null }));

    it('leaves the event out rather than skip the bin without a word', () => {
      // The region is 70 to 80; only 70 to 75 is inside it, and the 75 to 100 bin is neither inside nor outside.
      expect(locate(CUT_ELSEWHERE, twoMarkets(), { A70: 'yes', A80: 'no' })).toBeNull();
      // The lower edge straddled: the region is 75 to 100 against bins cut at 70 and 80.
      const lowerCut = [bin(null, 70, 0.1), bin(70, 80, 0.4), bin(80, null, 0.5)];
      expect(locate(lowerCut, [mkt('A75', { strikeLo: 75, strikeHi: null }), mkt('A100', { strikeLo: 100, strikeHi: null })], { A75: 'yes', A100: 'no' })).toBeNull();
    });

    it('counts the event as unlocated in the view', () => {
      const v = view(
        [snap('S', { markets: twoMarkets(), distribution: CUT_ELSEWHERE }), snap('OK', { markets: twoMarkets(), distribution: [bin(null, 70, 0.1), bin(70, 80, 0.5), bin(80, null, 0.4)] })],
        [out('S', 72, { A70: 'yes', A80: 'no' }), out('OK', 72, { A70: 'yes', A80: 'no' })],
      );
      expect(v.pit.unlocated).toBe(1);
      expect(v.pit.count).toBe(1);
    });

    it('leaves a region whose bins reach both edges as it was', () => {
      // Two bins fill 70 to 80 exactly, so their masses are summed.
      const split = [bin(null, 70, 0.1), bin(70, 75, 0.2), bin(75, 80, 0.3), bin(80, null, 0.4)];
      const located = locate(split, twoMarkets(), { A70: 'yes', A80: 'no' })!;
      expect(located.below).toBeCloseTo(0.1);
      expect(located.mass).toBeCloseTo(0.5);
    });
  });

  it('locates a ladder the same whatever the order of its markets', () => {
    const reversed = [...ladderMarkets()].reverse();
    expect(locate(LADDER_BINS, reversed, ladderResults([70]))).toEqual(locate(LADDER_BINS, ladderMarkets(), ladderResults([70])));
  });

  it('bins into tenths, with exactly 1 in the last', () => {
    expect(pitBin(0)).toBe(0);
    expect(pitBin(0.099)).toBe(0);
    expect(pitBin(0.1)).toBe(1);
    expect(pitBin(0.95)).toBe(9);
    expect(pitBin(1)).toBe(9);
  });

  it('keeps a PIT on a bin edge in the bin above it, though the sum that made it came out a hair under', () => {
    expect(0.3 + 0.4 + 0.1).toBeLessThan(0.8); // 0.7999999999999999
    expect(pitBin(pitOf({ below: 0.3 + 0.4 + 0.1, mass: 0.2 }, 0))).toBe(8);
    expect(pitBin(0.1 + 0.35 + 0.05)).toBe(5); // 0.49999999999999994 and so on
    expect(pitBin(0.7999)).toBe(7); // the slack is a rounding error's worth, no more
  });

  it('draws the same number for the same event and horizon, a different one otherwise, evenly enough', () => {
    expect(pitDraw('KXA-1', 3600)).toBe(pitDraw('KXA-1', 3600));
    expect(pitDraw('KXA-1', 3600)).not.toBe(pitDraw('KXA-2', 3600));
    expect(pitDraw('KXA-1', 3600)).not.toBe(pitDraw('KXA-1', 60));
    const draws = Array.from({ length: 2000 }, (_, i) => pitDraw(`KXA-${i}`, 3600));
    expect(draws.every((u) => u >= 0 && u < 1)).toBe(true);
    expect(draws.reduce((a, b) => a + b, 0) / draws.length).toBeGreaterThan(0.45);
    expect(draws.reduce((a, b) => a + b, 0) / draws.length).toBeLessThan(0.55);
  });

  it('fills the deciles evenly over many tickers', () => {
    const n = 10_000;
    const deciles = new Array<number>(10).fill(0);
    for (let i = 0; i < n; i += 1) deciles[Math.floor(pitDraw(`KXHIGHNY-26NOV${i}-B${i % 7}`, 3600) * 10)]! += 1;
    // 1000 expected in each, a standard deviation of about 30: 15% either way is five of them.
    for (const count of deciles) {
      expect(count).toBeGreaterThan(850);
      expect(count).toBeLessThan(1150);
    }
  });

  it('does not tie the draws of tickers that differ only in the last character', () => {
    const pairs = Array.from({ length: 3000 }, (_, i) => [pitDraw(`KXHIGHNY-26NOV${i}-T0`, 3600), pitDraw(`KXHIGHNY-26NOV${i}-T1`, 3600)] as const);
    const mx = pairs.reduce((a, [x]) => a + x, 0) / pairs.length;
    const my = pairs.reduce((a, [, y]) => a + y, 0) / pairs.length;
    const cov = pairs.reduce((a, [x, y]) => a + (x - mx) * (y - my), 0);
    const vx = pairs.reduce((a, [x]) => a + (x - mx) ** 2, 0);
    const vy = pairs.reduce((a, [, y]) => a + (y - my) ** 2, 0);
    expect(Math.abs(cov / Math.sqrt(vx * vy))).toBeLessThan(0.08); // 3000 pairs: independent draws correlate within about 0.02
    // And the ten values of a last character, side by side, are not an ascending run either.
    const run = Array.from({ length: 10 }, (_, c) => pitDraw(`KXHIGHNY-26NOV12-T${c}`, 3600));
    expect(run.filter((x, i) => i > 0 && x > run[i - 1]!).length).toBeLessThan(9);
    expect(run.filter((x, i) => i > 0 && x < run[i - 1]!).length).toBeLessThan(9);
  });

  it('spreads events that all landed in one wide bracket over every bin', () => {
    const wide = [mkt('W', { strikeLo: 0, strikeHi: 100 })];
    const snaps = Array.from({ length: 200 }, (_, i) => snap(`EV${i}`, { closeTs: i, markets: wide, distribution: [bin(0, 100, 1)] }));
    const v = view(snaps, snaps.map((s) => out(s.eventTicker, 50, { W: 'yes' })));
    expect(v.pit.count).toBe(200);
    expect(v.pit.bins.every((c) => c > 0)).toBe(true); // 20 expected in each bin
    expect(Math.min(...v.pit.bins)).toBeGreaterThan(5);
  });

  it('is the same on every redraw and whatever order the snapshots came in', () => {
    const snaps = Array.from({ length: 30 }, (_, i) => snap(`E${i}`, { closeTs: i, markets: bracketMarkets(), distribution: BRACKET_BINS }));
    const yesOf = ['LOW', 'B70', 'B72', 'HIGH'];
    const outs = snaps.map((s, i) => out(s.eventTicker, 71, bracketResults(yesOf[i % 4]!)));
    const a = view(snaps, outs);
    expect(view(snaps, outs).pit).toEqual(a.pit);
    expect(view([...snaps].reverse(), [...outs].reverse()).pit).toEqual(a.pit);
    expect(a.pit.count).toBe(30);
    expect(a.pit.bins.reduce((x, y) => x + y, 0)).toBe(30);
  });
});

describe('the width ratio', () => {
  it('is |settled - median| over half the middle 68%, with its mean and median', () => {
    const v = view(
      [snap('A', { closeTs: 3, distribution: HALVES }), snap('B', { closeTs: 2, distribution: HALVES }), snap('C', { closeTs: 1, distribution: HALVES })],
      [out('A', 15), out('B', 10), out('C', 3.2)],
    );
    // |15 - 10| / 6.8, |10 - 10| / 6.8 and |3.2 - 10| / 6.8
    expect(v.widthRatio.ratios.map((r) => r.eventTicker)).toEqual(['A', 'B', 'C']);
    expect(v.widthRatio.ratios[0]!.ratio).toBeCloseTo(5 / 6.8);
    expect(v.widthRatio.ratios[1]!.ratio).toBeCloseTo(0);
    expect(v.widthRatio.ratios[2]!.ratio).toBeCloseTo(1);
    expect(v.widthRatio.count).toBe(3);
    expect(v.widthRatio.mean).toBeCloseTo((5 / 6.8 + 0 + 1) / 3);
    expect(v.widthRatio.median).toBeCloseTo(5 / 6.8);
    expect(v.counts.entered.widthRatio).toBe(3);
  });

  it('takes the middle of two for an even count', () => {
    const v = view([snap('A', { closeTs: 2, distribution: HALVES }), snap('B', { closeTs: 1, distribution: HALVES })], [out('A', 10), out('B', 3.2)]);
    expect(v.widthRatio.median).toBeCloseTo(0.5);
  });

  it('is undefined for a width of 0, and counted', () => {
    const v = view([snap('Z', { distribution: [bin(10, 10, 1)] })], [out('Z', 12)]);
    expect(v.widthRatio.count).toBe(0);
    expect(v.widthRatio.zeroWidth).toBe(1);
    expect(v.widthRatio.openTail).toBe(0);
    expect(v.widthRatio.mean).toBeNull();
    expect(v.widthRatio.median).toBeNull();
    expect(v.pit.count).toBe(0); // no markets here, so the results do not say where it landed
  });

  it('needs the settled value but not the results, and the PIT the results but not the value', () => {
    const markets = [mkt('M', { strikeLo: 0, strikeHi: 10 }), mkt('N', { strikeLo: 10, strikeHi: 20 })];
    const v = view(
      [snap('VAL', { markets, distribution: HALVES }), snap('RES', { markets, distribution: HALVES })],
      [out('VAL', 15, {}), out('RES', null, { M: 'yes', N: 'no' })],
    );
    expect(v.counts.entered).toMatchObject({ widthRatio: 1, pit: 1 });
    expect(v.widthRatio.ratios.map((r) => r.eventTicker)).toEqual(['VAL']);
    expect(v.pit.unlocated).toBe(1); // VAL: no results
  });

  it('is undefined when a quantile sits at an open tail edge, and counted', () => {
    const v = view([snap('T', { distribution: [bin(null, 10, 0.2), bin(10, 20, 0.8)] }), snap('U', { distribution: [bin(0, 10, 0.8), bin(10, null, 0.2)] })], [out('T', 12), out('U', 5)]);
    expect(v.widthRatio.count).toBe(0);
    expect(v.widthRatio.openTail).toBe(2);
  });
});

describe('reliability', () => {
  it('buckets each market by its price into deciles, with the mean price and hit rate', () => {
    const v = view(
      [
        snap('A', { markets: [mkt('a1', { yesBid: 6800, yesAsk: 7200 }), mkt('a2', { yesBid: 1800, yesAsk: 2200 })] }), // 0.7 and 0.2
        snap('B', {
          markets: [
            mkt('b1', { probability: 0.95 }), // no middle: the probability stands in
            mkt('b2', { yesBid: null, yesAsk: 2000 }), // one empty side: no middle, no price
            mkt('b3'), // no middle and no probability
            mkt('b4', { yesBid: 5000, yesAsk: 5000 }), // 0.5, a boundary: the sixth decile
            mkt('b5', { yesBid: 5000, yesAsk: 5000 }), // no result in the outcome
          ],
        }),
      ],
      [out('A', null, { a1: 'yes', a2: 'no' }), out('B', null, { b1: 'yes', b2: 'no', b3: 'no', b4: 'yes' })],
    );
    const r = v.reliability;
    expect(r.buckets).toHaveLength(10);
    expect(r.buckets.map((b) => b.count)).toEqual([0, 0, 1, 0, 0, 1, 0, 1, 0, 1]);
    expect(r.buckets[2]).toMatchObject({ lo: 0.2, hi: 0.3, count: 1, hitRate: 0 });
    expect(r.buckets[2]!.meanPrice).toBeCloseTo(0.2);
    expect(r.buckets[5]).toMatchObject({ count: 1, hitRate: 1 });
    expect(r.buckets[7]!.meanPrice).toBeCloseTo(0.7);
    expect(r.buckets[9]!.meanPrice).toBeCloseTo(0.95);
    expect(r.buckets[9]!.hitRate).toBe(1);
    expect(r.buckets[0]).toMatchObject({ count: 0, meanPrice: null, hitRate: null });
    expect(r.markets).toBe(4);
    expect(r.events).toBe(2);
    expect(r.skippedNoPrice).toBe(2); // b2 (one side only) and b3
    expect(r.skippedNoResult).toBe(1);
    expect(v.counts.entered.reliabilityMarkets).toBe(4);
    expect(v.counts.entered.reliabilityEvents).toBe(2);
  });

  it('skips a one-sided book rather than put it at half a quote', () => {
    const v = view(
      [snap('A', { markets: [mkt('a1', { yesBid: 9000, yesAsk: null }), mkt('a2', { yesBid: null, yesAsk: 1000 })] })],
      [out('A', null, { a1: 'yes', a2: 'no' })],
    );
    expect(v.reliability.markets).toBe(0);
    expect(v.reliability.skippedNoPrice).toBe(2);
    expect(v.reliability.events).toBe(0);
  });

  it('uses the middle only of a book at most 10 cents wide, and counts a wider one as left out', () => {
    const v = view(
      [
        snap('A', {
          markets: [
            mkt('a1', { yesBid: 4000, yesAsk: 5000 }), // 10 cents: the middle, 0.45
            mkt('a2', { yesBid: 4000, yesAsk: 5001 }), // a hair over: no price
            mkt('a3', { yesBid: 1000, yesAsk: 9000 }), // far too wide
            mkt('a4', { probability: 0.2, yesBid: 1000, yesAsk: 9000 }), // a probability stands whatever the book
          ],
        }),
      ],
      [out('A', null, { a1: 'yes', a2: 'no', a3: 'no', a4: 'no' })],
    );
    expect(v.reliability.markets).toBe(2);
    expect(v.reliability.skippedNoPrice).toBe(2);
    expect(v.reliability.buckets[4]).toMatchObject({ count: 1, hitRate: 1 });
    expect(v.reliability.buckets[2]).toMatchObject({ count: 1, hitRate: 0 });
  });

  it('puts a price of exactly 1 in the top decile, and 0 in the bottom one', () => {
    const v = view(
      [snap('A', { markets: [mkt('a1', { probability: 1 }), mkt('a2', { yesBid: 10_000, yesAsk: 10_000 }), mkt('a3', { probability: 0 }), mkt('a4', { yesBid: 0, yesAsk: 0 })] })],
      [out('A', null, { a1: 'yes', a2: 'yes', a3: 'no', a4: 'no' })],
    );
    expect(v.reliability.buckets[9]).toMatchObject({ count: 2, hitRate: 1 });
    expect(v.reliability.buckets[9]!.meanPrice).toBeCloseTo(1);
    expect(v.reliability.buckets[0]).toMatchObject({ count: 2, hitRate: 0 });
    expect(v.reliability.markets).toBe(4);
  });

  it('keeps a price on a decile edge in the decile above it, though the arithmetic came out a hair under', () => {
    // 0.1 + 0.2 + 0.4 + 0.3 style sums are a hair off; a probability that is such a sum must not drop a decile.
    const p = 0.1 + 0.35 + 0.05; // 0.49999999999999994
    const v = view([snap('A', { markets: [mkt('a1', { probability: p })] })], [out('A', null, { a1: 'yes' })]);
    expect(v.reliability.buckets[5]!.count).toBe(1);
  });

  it('averages the price and the hits of a bucket with several markets', () => {
    const v = view(
      [snap('A', { markets: [mkt('a1', { yesBid: 3000, yesAsk: 3200 }), mkt('a2', { yesBid: 3600, yesAsk: 3800 }), mkt('a3', { yesBid: 3300, yesAsk: 3300 }), mkt('a4', { probability: 0.31 })] })],
      [out('A', null, { a1: 'yes', a2: 'no', a3: 'no', a4: 'yes' })],
    );
    const b = v.reliability.buckets[3]!;
    expect(b.count).toBe(4);
    expect(b.meanPrice).toBeCloseTo((0.31 + 0.37 + 0.33 + 0.31) / 4);
    expect(b.hitRate).toBeCloseTo(0.5);
  });

  it('takes the probability before the middle, and the middle only of a two-sided book', () => {
    const m = mkt('x', { yesBid: 4000, yesAsk: 4400, probability: 0.3 });
    expect(marketProbability(m)).toBeCloseTo(0.3);
    expect(marketProbability(mkt('y', { yesBid: 4000, yesAsk: 4400 }))).toBeCloseTo(0.42);
    expect(marketProbability(mkt('y', { probability: 0.3 }))).toBeCloseTo(0.3);
    expect(marketProbability(mkt('z'))).toBeNull();
    expect(marketProbability(mkt('o', { yesBid: null, yesAsk: 2000 }))).toBeNull(); // one side only
    expect(marketProbability(mkt('o', { yesBid: 6000, yesAsk: null }))).toBeNull();
    expect(marketProbability(mkt('w', { yesBid: 6000, yesAsk: 5000 }))).toBeNull(); // crossed: no middle
    expect(marketProbability(mkt('n', { yesBid: 4000, yesAsk: 5000 }))).toBeCloseTo(0.45); // exactly 10 cents wide: still a price
    expect(marketProbability(mkt('s', { yesBid: 4000, yesAsk: 5001 }))).toBeNull(); // wider than 10 cents: none
    expect(marketProbability(mkt('v', { probability: Number.NaN }))).toBeNull();
    expect(marketProbability(mkt('u', { probability: 1.2 }))).toBe(1); // kept a probability
    expect(marketProbability(mkt('t', { yesBid: 10_000, yesAsk: 10_000 }))).toBe(1);
  });
});

describe('the Brier score', () => {
  it('is the mean of (p - o)^2 over an event`s markets, averaged over events', () => {
    const v = view(
      [
        snap('A', { markets: [mkt('a1', { probability: 0.6 }), mkt('a2', { probability: 0.4 })] }), // (0.4^2 + 0.4^2) / 2 = 0.16
        snap('B', { markets: [mkt('b1', { yesBid: 8800, yesAsk: 9200 }), mkt('b2', { yesBid: 800, yesAsk: 1200 })] }), // the middles 0.9 and 0.1: (0.01 + 0.01) / 2 = 0.01
      ],
      [out('A', null, { a1: 'yes', a2: 'no' }), out('B', null, { b1: 'yes', b2: 'no' })],
    );
    expect(v.brier.count).toBe(2);
    expect(v.brier.mean).toBeCloseTo(0.085);
    expect(v.brier.skipped).toBe(0);
    expect(v.counts.entered.brier).toBe(2);
  });

  it('averages per event, not over every market pooled', () => {
    // A 2-market event of mean 0.16 and a 10-market event of mean 0.01: 0.085 by event, where pooling the 12 markets would give 0.0333.
    const two = [mkt('a1', { probability: 0.6 }), mkt('a2', { probability: 0.4 })]; // (0.4^2 + 0.4^2) / 2 = 0.16
    const ten = Array.from({ length: 10 }, (_, i) => mkt(`b${i}`, { probability: 0.9 })); // all yes: 0.1^2 = 0.01 each
    const v = view(
      [snap('A', { markets: two }), snap('B', { markets: ten })],
      [out('A', null, { a1: 'yes', a2: 'no' }), out('B', null, Object.fromEntries(ten.map((m) => [m.ticker, 'yes' as const])))],
    );
    expect(v.brier.count).toBe(2);
    expect(v.brier.mean).toBeCloseTo(0.085);
  });

  it('leaves out an event with a market whose book is wider than 10 cents and has no probability', () => {
    const v = view(
      [
        snap('NARROW', { markets: [mkt('n1', { yesBid: 4000, yesAsk: 5000 })] }), // exactly 10 cents: the middle, 0.45
        snap('WIDE', { markets: [mkt('w1', { yesBid: 4000, yesAsk: 5001 })] }),
      ],
      [out('NARROW', null, { n1: 'yes' }), out('WIDE', null, { w1: 'yes' })],
    );
    expect(v.brier.count).toBe(1);
    expect(v.brier.skipped).toBe(1);
    expect(v.brier.mean).toBeCloseTo(0.55 ** 2);
  });

  it('does not grow with the number of markets in an event', () => {
    // The same miss of 0.2 on every market: 0.04 for an event of 2 markets and for one of 10.
    const few = Array.from({ length: 2 }, (_, i) => mkt(`f${i}`, { probability: 0.8 }));
    const many = Array.from({ length: 10 }, (_, i) => mkt(`m${i}`, { probability: 0.8 }));
    const v = view(
      [snap('F', { markets: few }), snap('M', { markets: many })],
      [out('F', null, Object.fromEntries(few.map((m) => [m.ticker, 'yes' as const]))), out('M', null, Object.fromEntries(many.map((m) => [m.ticker, 'yes' as const])))],
    );
    expect(v.brier.mean).toBeCloseTo(0.04);
  });

  it('uses the probability when there is one, even if the middle says otherwise', () => {
    const v = view([snap('A', { markets: [mkt('a1', { probability: 0.5, yesBid: 9000, yesAsk: 9000 })] })], [out('A', null, { a1: 'yes' })]);
    expect(v.brier.mean).toBeCloseTo(0.25);
  });

  it('leaves out an event with a market without a result or a price, or missing from the snapshot, rather than score part of it', () => {
    const v = view(
      [
        snap('A', { markets: [mkt('a1', { probability: 1 }), mkt('a2', { probability: 0 })] }), // perfect: 0
        snap('B', { markets: [mkt('b1', { probability: 0.5 }), mkt('b2', { probability: 0.5 })] }), // b2 has no result
        snap('C', { markets: [mkt('c1', { probability: 0.5 }), mkt('c2')] }), // c2 has no price
        snap('D'), // no markets
        snap('E', { markets: [mkt('e1', { probability: 0.5 }), mkt('e2', { yesBid: null, yesAsk: 2000 })] }), // e2's book has one side only
        snap('F', { markets: [mkt('f1', { probability: 0.5 })] }), // Kalshi's outcome has f2 too, which the snapshot never saw
      ],
      [
        out('A', null, { a1: 'yes', a2: 'no' }),
        out('B', null, { b1: 'yes' }),
        out('C', null, { c1: 'yes', c2: 'no' }),
        out('D', 5),
        out('E', null, { e1: 'yes', e2: 'no' }),
        out('F', null, { f1: 'yes', f2: 'no' }),
      ],
    );
    expect(v.brier.count).toBe(1);
    expect(v.brier.mean).toBeCloseTo(0);
    expect(v.brier.skipped).toBe(5);
  });

  it('leaves out an event when Kalshi has no result yet for a market of its outcome', () => {
    const v = view([snap('A', { markets: [mkt('a1', { probability: 0.5 }), mkt('a2', { probability: 0.5 })] })], [out('A', null, { a1: 'yes', a2: null })]);
    expect(v.brier.count).toBe(0);
    expect(v.brier.skipped).toBe(1);
  });
});

describe('the log score', () => {
  it('is -ln of the probability of the bin the outcome landed in, averaged over events', () => {
    const v = view(
      [
        snap('A', { markets: bracketMarkets(), distribution: BRACKET_BINS }),
        snap('B', { markets: bracketMarkets(), distribution: BRACKET_BINS }),
      ],
      [out('A', 71, bracketResults('B70')), out('B', 72.5, bracketResults('B72'))],
    );
    // A: the 70 to 71 bracket held 0.2; B: the 72 to 73 one held 0.4.
    expect(v.log.count).toBe(2);
    expect(v.log.mean).toBeCloseTo((-Math.log(0.2) - Math.log(0.4)) / 2);
    expect(v.log.skipped).toBe(0);
    expect(v.counts.entered.log).toBe(2);
  });

  it('scores a threshold ladder by the bin between the strikes, not a single yes market', () => {
    // Above 70 and above 80 both settled yes: a scheme that looked for one yes market would have dropped the event.
    const v = view([snap('L', { markets: ladderMarkets(), distribution: LADDER_BINS })], [out('L', 85, ladderResults([70, 80]))]);
    expect(v.log.count).toBe(1);
    expect(v.log.mean).toBeCloseTo(-Math.log(0.3)); // the 80 to 90 bin
  });

  it('clamps the probability to [0.001, 0.999]', () => {
    expect(LOG_CLAMP_LOW).toBe(0.001);
    expect(LOG_CLAMP_HIGH).toBe(0.999);
    const m = [mkt('a1', { strikeLo: 0, strikeHi: 10 }), mkt('a2', { strikeLo: 10, strikeHi: 20 })];
    const impossible = view([snap('A', { markets: m, distribution: [bin(0, 10, 0), bin(10, 20, 1)] })], [out('A', 5, { a1: 'yes', a2: 'no' })]);
    expect(impossible.log.mean).toBeCloseTo(-Math.log(0.001)); // about 6.908, not infinity
    const certain = view([snap('A', { markets: m, distribution: [bin(0, 10, 1), bin(10, 20, 0)] })], [out('A', 5, { a1: 'yes', a2: 'no' })]);
    expect(certain.log.mean).toBeCloseTo(-Math.log(0.999));
    expect(certain.log.mean).toBeGreaterThan(0);
  });

  it('leaves out an event with no distribution, or whose results do not single out a bin', () => {
    const v = view(
      [
        snap('NODIST', { markets: bracketMarkets() }),
        snap('NONE', { markets: bracketMarkets(), distribution: BRACKET_BINS }),
        snap('TWO', { markets: bracketMarkets(), distribution: BRACKET_BINS }),
        snap('OK', { markets: bracketMarkets(), distribution: BRACKET_BINS }),
      ],
      [out('NODIST', 71, bracketResults('B70')), out('NONE', 71, bracketResults(null)), out('TWO', 71, { ...bracketResults('B70'), B72: 'yes' }), out('OK', 71, bracketResults('B70'))],
    );
    expect(v.log.count).toBe(1);
    expect(v.log.skipped).toBe(3);
    expect(v.log.mean).toBeCloseTo(-Math.log(0.2));
  });
});

describe('which snapshots count', () => {
  const markets = [mkt('m1', { probability: 0.6, strikeLo: 0, strikeHi: 10 }), mkt('m2', { probability: 0.4, strikeLo: 10, strikeHi: 20 })];
  const results = { m1: 'yes', m2: 'no' } as const;

  it('keeps a snapshot not observed out of every figure, and counts it by reason', () => {
    const v = view(
      [
        snap('A', { markets, distribution: HALVES }),
        snap('B', { observed: false, notObservedReason: 'closed', proof: null, method: null }),
        snap('C', { observed: false, notObservedReason: 'read-failed', proof: null, method: null }),
        snap('D', { observed: false, notObservedReason: null, proof: null, method: null }),
        snap('E', { horizonSec: 60, markets, distribution: HALVES }), // another horizon
      ],
      [out('A', 15, results), out('B', 15, results), out('C', 15, results), out('D', 15, results), out('E', 15, results)],
    );
    expect(v.counts.total).toBe(4);
    expect(v.counts.duplicates).toBe(0);
    expect(v.counts.observed).toBe(1);
    expect(v.counts.notObserved).toEqual({ closed: 1, readFailed: 1, unknown: 1 });
    expect(v.events.map((e) => e.eventTicker)).toEqual(['A']);
    expect(v.pit.count).toBe(1);
    expect(v.brier.count).toBe(1);
    expect(v.reliability.events).toBe(1);
  });

  it('keeps an unsettled event out of every figure', () => {
    const v = view(
      [snap('A', { markets, distribution: HALVES }), snap('NOOUT', { markets, distribution: HALVES }), snap('EMPTY', { markets, distribution: HALVES })],
      [out('A', 15, results), out('EMPTY', null, { m1: null, m2: null })],
    );
    expect(v.counts.observed).toBe(3);
    expect(v.counts.observedUnsettled).toBe(2);
    expect(v.counts.settled).toBe(1);
    expect(v.events).toHaveLength(1);
    expect(v.pit.count).toBe(1);
  });

  it('keeps a snapshot with no distribution out of the PIT, the width ratio and the log score only', () => {
    const v = view([snap('A', { markets, distribution: HALVES }), snap('B', { markets })], [out('A', 15, results), out('B', 15, results)]);
    expect(v.counts.settled).toBe(2);
    expect(v.counts.withDistribution).toBe(1);
    expect(v.counts.entered).toEqual({ pit: 1, widthRatio: 1, reliabilityEvents: 2, reliabilityMarkets: 4, brier: 2, log: 1 });
  });
});

describe('one snapshot per event and horizon', () => {
  const markets = [mkt('m1', { probability: 0.6, strikeLo: 0, strikeHi: 10 }), mkt('m2', { probability: 0.4, strikeLo: 10, strikeHi: 20 })];
  const results = { m1: 'yes', m2: 'no' } as const;

  it('keeps the one with the latest close and counts the others as duplicates', () => {
    const v = view(
      [
        snap('A', { closeTs: 100, markets, distribution: HALVES }),
        snap('A', { closeTs: 300, markets, distribution: HALVES }), // the close moved later
        snap('A', { closeTs: 200, markets, distribution: HALVES }),
        snap('B', { closeTs: 100, markets, distribution: HALVES }),
        snap('A', { closeTs: 999, horizonSec: 60, markets, distribution: HALVES }), // another horizon: not this view's business
      ],
      [out('A', 5, results), out('B', 5, results)],
    );
    expect(v.counts.total).toBe(4);
    expect(v.counts.duplicates).toBe(2);
    expect(v.counts.observed).toBe(2);
    expect(v.counts.settled).toBe(2);
    expect(v.events.map((e) => [e.eventTicker, e.closeTs])).toEqual([['A', 300], ['B', 100]]);
    // Not scored: every figure rests on two events, not four.
    expect(v.pit.count).toBe(2);
    expect(v.brier.count).toBe(2);
    expect(v.log.count).toBe(2);
    expect(v.reliability.events).toBe(2);
    expect(v.counts.total).toBe(v.counts.duplicates + v.counts.observed + v.counts.notObserved.closed + v.counts.notObserved.readFailed + v.counts.notObserved.unknown);
  });

  it('keeps the latest close even when that snapshot was not observed, and never the older one in its place', () => {
    const v = view(
      [snap('A', { closeTs: 100, markets, distribution: HALVES }), snap('A', { closeTs: 200, observed: false, notObservedReason: 'closed', proof: null, method: null })],
      [out('A', 5, results)],
    );
    expect(v.counts.duplicates).toBe(1);
    expect(v.counts.notObserved.closed).toBe(1);
    expect(v.counts.observed).toBe(0);
    expect(v.events).toEqual([]);
  });

  it('gives the same view whatever order the snapshots came in', () => {
    const rows = [snap('A', { closeTs: 100, markets }), snap('A', { closeTs: 300, markets }), snap('A', { closeTs: 200, markets })];
    expect(view([...rows].reverse(), [out('A', 5, results)])).toEqual(view(rows, [out('A', 5, results)]));
  });
});

describe('an empty series', () => {
  it('gives an empty view with zero counts and no mean', () => {
    const v = view([], []);
    expect(v.events).toEqual([]);
    expect(v.pit).toEqual({ bins: new Array(10).fill(0), count: 0, unlocated: 0 });
    expect(v.widthRatio).toMatchObject({ ratios: [], count: 0, mean: null, median: null });
    expect(v.reliability.markets).toBe(0);
    expect(v.reliability.buckets.every((b) => b.count === 0 && b.hitRate === null)).toBe(true);
    expect(v.brier).toEqual({ mean: null, count: 0, skipped: 0 });
    expect(v.log).toEqual({ mean: null, count: 0, skipped: 0 });
    expect(v.counts.total).toBe(0);
    expect(v.counts.duplicates).toBe(0);
    expect(v.counts.entered).toEqual({ pit: 0, widthRatio: 0, reliabilityEvents: 0, reliabilityMarkets: 0, brier: 0, log: 0 });
  });

  it('gives the same for a horizon nothing was taken at', () => {
    expect(view([snap('A')], [out('A', 1)], 99).counts.total).toBe(0);
  });
});
