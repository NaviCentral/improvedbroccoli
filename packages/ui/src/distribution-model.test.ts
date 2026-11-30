import type { DistributionBin } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { buildDistribution, DOT_COUNT, MIN_DOT_RADIUS, moveText, niceTicks, noShapeText, percentText, quantileText, shapeNotes, stackDots, totalText, valueText } from './distribution-model';

const bin = (lo: number | null, hi: number | null, p: number): DistributionBin => ({ lo, hi, p });

const build = (bins: DistributionBin[]) => {
  const shape = buildDistribution(bins);
  if (!shape) throw new Error('expected a shape');
  return shape;
};

describe('the quantile dots', () => {
  it('are 50 at (i + 0.5) / 50, spread evenly inside a closed bin', () => {
    const s = build([bin(0, 10, 0.5), bin(10, 20, 0.5)]);
    expect(s.dots).toHaveLength(DOT_COUNT);
    expect(s.dots[0]!.p).toBeCloseTo(0.01);
    expect(s.dots[0]!.value).toBeCloseTo(0.2); // 1% is 2% of the way through the first bin
    expect(s.dots[24]!.value).toBeCloseTo(9.8);
    expect(s.dots[25]!.value).toBeCloseTo(10.2);
    expect(s.dots[49]!.value).toBeCloseTo(19.8);
    expect(s.dots.every((d) => d.tail === null)).toBe(true);
  });

  it('put a quantile in an open tail at the tail edge and flag it', () => {
    const s = build([bin(null, 70, 0.1), bin(70, 80, 0.8), bin(80, null, 0.1)]);
    const below = s.dots.filter((d) => d.tail === 'below');
    const above = s.dots.filter((d) => d.tail === 'above');
    expect(below).toHaveLength(5);
    expect(above).toHaveLength(5);
    expect(below.every((d) => d.value === 70)).toBe(true);
    expect(above.every((d) => d.value === 80)).toBe(true);
    // The rest are spread over the closed bin.
    expect(s.dots[5]!.value).toBeCloseTo(70 + (0.11 - 0.1) / 0.8 * 10);
  });

  it('are in ascending order of value', () => {
    const s = build([bin(null, 5, 0.05), bin(5, 6, 0.3), bin(6, 9, 0.5), bin(9, null, 0.15)]);
    const values = s.dots.map((d) => d.value);
    expect(values).toEqual([...values].sort((a, b) => a - b));
  });

  it('skip bins with no probability', () => {
    const s = build([bin(0, 10, 0), bin(10, 20, 1), bin(20, 30, 0)]);
    expect(s.dots[0]!.value).toBeCloseTo(10.1);
    expect(s.dots[49]!.value).toBeCloseTo(19.9);
  });

  it('are all inside the one bin when all the mass is in it', () => {
    const s = build([bin(null, 0, 0), bin(0, 4, 1), bin(4, null, 0)]);
    expect(s.dots.every((d) => d.value > 0 && d.value < 4 && d.tail === null)).toBe(true);
  });

  it('are all at the edge when all the mass is in a tail', () => {
    const s = build([bin(0, 4, 0), bin(4, null, 1)]);
    expect(s.dots.every((d) => d.value === 4 && d.tail === 'above')).toBe(true);
  });

  it('work for a single closed bin', () => {
    const s = build([bin(2, 4, 1)]);
    expect(s.median.value).toBeCloseTo(3);
    expect(s.min).toBe(2);
    expect(s.max).toBe(4);
  });

  it('are still 50 for a single bin, spread evenly across it', () => {
    const s = build([bin(2, 4, 1)]);
    expect(s.dots).toHaveLength(DOT_COUNT);
    const steps = s.dots.slice(1).map((d, i) => d.value - s.dots[i]!.value);
    for (const step of steps) expect(step).toBeCloseTo(2 / DOT_COUNT, 9);
    expect(s.dots[0]!.value).toBeCloseTo(2 + 0.5 * (2 / DOT_COUNT), 9);
  });

  it('are spread evenly inside one bin of several, at its probability per dot', () => {
    const s = build([bin(0, 10, 0.2), bin(10, 20, 0.6), bin(20, 30, 0.2)]);
    const middle = s.dots.filter((d) => d.value > 10 && d.value < 20);
    expect(middle).toHaveLength(30); // 60% of 50 dots
    for (let i = 1; i < middle.length; i++) expect(middle[i]!.value - middle[i - 1]!.value).toBeCloseTo(10 / 30, 9);
  });

  it('are in strictly ascending order of value when they are in closed bins', () => {
    const s = build([bin(0, 5, 0.2), bin(5, 6, 0.3), bin(6, 9, 0.5)]);
    for (let i = 1; i < s.dots.length; i++) expect(s.dots[i]!.value).toBeGreaterThan(s.dots[i - 1]!.value);
  });

  it('have p at (i + 0.5) / 50 for all 50', () => {
    const s = build([bin(null, 70, 0.1), bin(70, 80, 0.8), bin(80, null, 0.1)]);
    expect(s.dots.map((d) => d.p)).toEqual(Array.from({ length: DOT_COUNT }, (_, i) => (i + 0.5) / DOT_COUNT));
  });

  it('count a quantile exactly at a tail mass as in the tail, and the next one as out of it', () => {
    const below = build([bin(null, 70, 0.09), bin(70, 80, 0.91)]);
    expect(below.dots[4]!.p).toBeCloseTo(0.09);
    expect(below.dots[4]).toMatchObject({ value: 70, tail: 'below' });
    expect(below.dots[5]!.tail).toBeNull();
    const above = build([bin(70, 80, 0.91), bin(80, null, 0.09)]);
    expect(above.dots[45]!.p).toBeCloseTo(0.91);
    expect(above.dots[45]!.tail).toBeNull(); // the top of the closed bin
    expect(above.dots[46]).toMatchObject({ value: 80, tail: 'above' });
  });

  it('are all at the one value when the only bin has no width', () => {
    const s = build([bin(5, 5, 1)]);
    expect(s.dots.every((d) => d.value === 5 && d.tail === null)).toBe(true);
    expect(s.min).toBe(5);
    expect(s.max).toBe(5);
  });

  it('put the dots of a zero-width bin among others at its value, with a vertical step in the curve', () => {
    const s = build([bin(0, 10, 0.4), bin(10, 10, 0.2), bin(10, 20, 0.4)]);
    expect(s.dots.filter((d) => d.value === 10)).toHaveLength(10); // 20% of 50
    const at10 = s.curve.filter((p) => p.x === 10).map((p) => p.cum);
    expect(at10).toHaveLength(2);
    expect(at10[0]).toBeCloseTo(0.4);
    expect(at10[1]).toBeCloseTo(0.6);
  });
});

describe('normalising', () => {
  it('scales probabilities that do not add up to 1, and says by how much', () => {
    const s = build([bin(0, 10, 0.4), bin(10, 20, 0.4)]);
    expect(s.rescaledFrom).toBeCloseTo(0.8);
    expect(s.bins.map((b) => b.p)).toEqual([0.5, 0.5]);
    expect(s.median.value).toBeCloseTo(10);
  });

  it('leaves a total within a rounding error of 1 as it is, with no note', () => {
    const s = build([bin(0, 10, 0.3333333333), bin(10, 20, 0.3333333333), bin(20, 30, 0.3333333334)]);
    expect(s.rescaledFrom).toBeNull();
  });

  it('counts a negative probability as 0, and says so', () => {
    const s = build([bin(0, 10, -0.2), bin(10, 20, 1)]);
    expect(s.bins[0]!.p).toBe(0);
    expect(s.median.value).toBeCloseTo(15);
    expect(s.coercedBins).toBe(1);
    expect(s.rescaledFrom).toBeCloseTo(0.8); // the total as sent, with the negative in it
    expect(shapeNotes(s)).toHaveLength(2);
  });

  it('counts a probability that is not a number as 0, and says so', () => {
    const s = build([bin(0, 10, Number.NaN), bin(10, 20, 1)]);
    expect(s.bins[0]!.p).toBe(0);
    expect(s.coercedBins).toBe(1);
    expect(s.rescaledFrom).toBeNull(); // 1 as sent, once the NaN is not counted
    expect(shapeNotes(s)).toEqual(['1 range with a negative or missing probability counted as 0']);
  });

  it('leaves out a bin open at both ends that carries probability, and says so', () => {
    const s = build([bin(null, null, 0.2), bin(0, 10, 0.4), bin(10, 20, 0.4)]);
    expect(s.droppedBins).toBe(1);
    expect(s.rescaledFrom).toBeNull(); // the total as sent was 1: the drop is its own note
    expect(s.bins).toHaveLength(2);
    expect(shapeNotes(s)).toEqual(['1 range open at both ends left out']);
    const more = build([bin(null, null, 0.5), bin(null, null, 0.1), bin(0, 10, 1)]);
    expect(more.rescaledFrom).toBeCloseTo(1.6); // the total as sent, dropped bins included
    expect(shapeNotes(more)).toEqual(['probabilities added to 160%, scaled to 100%', '2 ranges open at both ends left out']);
  });

  it('does not note a bin open at both ends that carries nothing', () => {
    const s = build([bin(null, null, 0), bin(0, 10, 1)]);
    expect(s.droppedBins).toBe(0);
    expect(shapeNotes(s)).toEqual([]);
  });

  it('notes a total off by a small amount, not only past 0.5%', () => {
    const s = build([bin(0, 10, 0.5), bin(10, 20, 0.5002)]);
    expect(s.rescaledFrom).toBeCloseTo(1.0002);
    expect(shapeNotes(s)).toEqual(['probabilities added to 100.02%, scaled to 100%']);
    expect(build([bin(0, 10, 0.5), bin(10, 20, 0.5 + 5e-7)]).rescaledFrom).toBeNull();
  });

  it('writes a total with the digits that tell it from 100%', () => {
    expect(totalText(0.8)).toBe('80%');
    expect(totalText(1.2)).toBe('120%');
    expect(totalText(1.0002)).toBe('100.02%');
    expect(totalText(1.000002)).toBe('100.0002%');
  });

  it('puts bins that are not in ascending order in order', () => {
    const s = build([bin(10, 20, 0.5), bin(80, null, 0.1), bin(0, 10, 0.3), bin(null, 0, 0.1)]);
    expect(s.bins.map((b) => [b.lo, b.hi])).toEqual([[null, 0], [0, 10], [10, 20], [80, null]]);
    const values = s.dots.map((d) => d.value);
    expect(values).toEqual([...values].sort((a, b) => a - b));
    const cums = s.curve.map((p) => p.cum);
    expect(cums).toEqual([...cums].sort((a, b) => a - b));
  });

  it('has nothing to draw with no bins, no probability, or no finite edge', () => {
    expect(buildDistribution([])).toBeNull();
    expect(buildDistribution([bin(0, 10, 0), bin(10, 20, 0)])).toBeNull();
    expect(buildDistribution([bin(null, null, 1)])).toBeNull();
  });

  it('says why there is nothing to draw: no ranges, no bounds, or bounds with no probability', () => {
    expect(noShapeText([])).toBe('there are no ranges to draw');
    expect(noShapeText([bin(null, null, 1)])).toBe('the ranges have no numeric bounds to draw');
    expect(noShapeText([bin(null, null, 1), bin(0, 10, 0)])).toBe('the ranges have no numeric bounds to draw'); // the probability is in a range that can't be placed
    expect(noShapeText([bin(0, 10, 0), bin(10, 20, 0)])).toBe('the ranges carry no probability to draw');
    expect(noShapeText([bin(0, 10, Number.NaN)])).toBe('the ranges carry no probability to draw');
  });
});

describe('the median and the middle 68%', () => {
  it('are the 50%, 16% and 84% quantiles', () => {
    const s = build([bin(0, 10, 0.5), bin(10, 20, 0.5)]);
    expect(s.median.value).toBeCloseTo(10);
    expect(s.low68.value).toBeCloseTo(3.2);
    expect(s.high68.value).toBeCloseTo(16.8);
  });

  it('carry the tail flag when they fall in a tail', () => {
    const s = build([bin(null, 70, 0.2), bin(70, 80, 0.2), bin(80, null, 0.6)]);
    expect(s.low68).toMatchObject({ value: 70, tail: 'below' });
    expect(s.median).toMatchObject({ value: 80, tail: 'above' });
    expect(s.high68).toMatchObject({ value: 80, tail: 'above' });
    expect(quantileText(s.low68)).toBe('below 70');
    expect(quantileText(s.high68)).toBe('above 80');
  });

  it('is written as one tail when both ends are in it, not as "above 80 to above 80"', () => {
    const above = build([bin(70, 80, 0.1), bin(80, null, 0.9)]);
    expect(above.low68).toMatchObject({ value: 80, tail: 'above' });
    expect(above.high68).toMatchObject({ value: 80, tail: 'above' });
    expect(moveText(above.low68, above.high68)).toBe('beyond 80');
    const below = build([bin(null, 70, 0.9), bin(70, 80, 0.1)]);
    expect(moveText(below.low68, below.high68)).toBe('below 70');
  });

  it('is written as a range otherwise, with a tail named at its end', () => {
    const closed = build([bin(0, 10, 0.5), bin(10, 20, 0.5)]);
    expect(moveText(closed.low68, closed.high68)).toBe('3.2 to 16.8');
    const mixed = build([bin(null, 70, 0.2), bin(70, 80, 0.5), bin(80, null, 0.3)]);
    expect(moveText(mixed.low68, mixed.high68)).toBe('below 70 to above 80');
  });
});

describe('the cumulative curve', () => {
  it('has a point at each edge, from 0 to 1', () => {
    const s = build([bin(0, 10, 0.25), bin(10, 20, 0.5), bin(20, 30, 0.25)]);
    expect(s.curve).toEqual([
      { x: 0, cum: 0 },
      { x: 10, cum: 0.25 },
      { x: 20, cum: 0.75 },
      { x: 30, cum: 1 },
    ]);
  });

  it('steps up at a tail edge by the tail mass', () => {
    const s = build([bin(null, 70, 0.25), bin(70, 80, 0.5), bin(80, null, 0.25)]);
    expect(s.curve).toEqual([
      { x: 70, cum: 0 },
      { x: 70, cum: 0.25 },
      { x: 80, cum: 0.75 },
      { x: 80, cum: 1 },
    ]);
  });

  it('runs flat across a gap between brackets', () => {
    const s = build([bin(71, 72, 0.5), bin(73, 74, 0.5)]);
    expect(s.curve).toEqual([
      { x: 71, cum: 0 },
      { x: 72, cum: 0.5 },
      { x: 73, cum: 0.5 },
      { x: 74, cum: 1 },
    ]);
  });

  it('is one step when all the mass is in a tail', () => {
    expect(build([bin(null, 4, 1)]).curve).toEqual([
      { x: 4, cum: 0 },
      { x: 4, cum: 1 },
    ]);
    expect(build([bin(0, 4, 0), bin(4, null, 1)]).curve).toEqual([
      { x: 0, cum: 0 },
      { x: 4, cum: 0 },
      { x: 4, cum: 1 },
    ]);
  });

  it('has no step for a tail with no probability', () => {
    const s = build([bin(null, 70, 0), bin(70, 80, 1), bin(80, null, 0)]);
    expect(s.curve).toEqual([
      { x: 70, cum: 0 },
      { x: 80, cum: 1 },
    ]);
  });
});

describe('the mean', () => {
  it('is shown, as approximate, when the open tails together hold under 2%', () => {
    const s = build([bin(null, 0, 0.005), bin(0, 10, 0.5), bin(10, 20, 0.49), bin(20, null, 0.005)]);
    expect(s.mean?.approximate).toBe(true);
    // The tails at their edges (0 and 20), the closed bins at their middles.
    expect(s.mean!.value).toBeCloseTo(0.005 * 0 + 0.5 * 5 + 0.49 * 15 + 0.005 * 20);
    expect(s.meanNote).toBeNull();
  });

  it('is shown just under 2%, and missing at 2% however the rounding of the division falls', () => {
    const tails = (low: number, high: number) => build([bin(null, 0, low), bin(0, 10, 1 - low - high), bin(10, null, high)]);
    expect(tails(0.0099999, 0.01).mean).not.toBeNull(); // 1.99999%
    expect(tails(0.01, 0.01).mean).toBeNull(); // 2%
    // 1.2% and 0.8% add to 2% only to within a rounding error, and must not land on the side that shows a mean.
    expect(tails(0.012, 0.008).mean).toBeNull();
    expect(tails(0.012, 0.008).meanNote).toBe('the open-ended outcomes hold 2.0%');
    expect(tails(0.008, 0.012).mean).toBeNull();
    // under 2% after the division by a total that is not 1
    const scaled = build([bin(null, 0, 0.0132), bin(0, 10, 0.9868 * 1.1), bin(10, null, 0.0088)]);
    expect(scaled.openTailMass).toBeLessThan(0.02);
    expect(scaled.mean).not.toBeNull();
  });

  it('is missing, with the reason, when the tails hold 2% or more', () => {
    const s = build([bin(null, 0, 0.1), bin(0, 10, 0.8), bin(10, null, 0.1)]);
    expect(s.mean).toBeNull();
    expect(s.meanNote).toBe('the open-ended outcomes hold 20%');
    const edge = build([bin(null, 0, 0.01), bin(0, 10, 0.98), bin(10, null, 0.01)]);
    expect(edge.mean).toBeNull();
    expect(edge.meanNote).toBe('the open-ended outcomes hold 2.0%');
  });

  it('treats tails a hair under 2% as 2%, so that no mean appears on a rounding error', () => {
    // The tails hold 2% less one part in 10^12: a plain comparison with the limit would show a mean here.
    const s = build([bin(null, 0, 0.01), bin(0, 10, 0.98), bin(10, null, 0.01 - 1e-12)]);
    expect(s.openTailMass).toBeLessThan(0.02);
    expect(s.mean).toBeNull();
  });

  it('is the middle of a lone closed bin, and ignores a tail with no probability', () => {
    expect(build([bin(2, 4, 1)]).mean?.value).toBeCloseTo(3);
    expect(build([bin(null, 2, 0), bin(2, 4, 1), bin(4, null, 0)]).mean?.value).toBeCloseTo(3);
  });
});

describe('text and axis helpers', () => {
  it('writes values without trailing zeros', () => {
    expect(valueText(70)).toBe('70');
    expect(valueText(70.5)).toBe('70.5');
    expect(valueText(5000)).toBe('5,000');
    expect(valueText(1.23456)).toBe('1.23');
  });

  it('writes a percentage with a decimal under 10%', () => {
    expect(percentText(0.123)).toBe('12%');
    expect(percentText(0.0123)).toBe('1.2%');
  });

  it('picks round ticks inside the span', () => {
    expect(niceTicks(0, 100, 5)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(niceTicks(63, 81, 4)).toEqual([65, 70, 75, 80]);
    expect(niceTicks(5, 5, 4)).toEqual([5]);
  });
});

describe('stacking the dots', () => {
  it('puts spread-out dots in one row', () => {
    const { rows } = stackDots([0, 20, 40, 60], 100);
    expect(rows).toEqual([0, 0, 0, 0]);
  });

  it('stacks dots at the same place in a column', () => {
    const { rows } = stackDots([10, 10, 10], 100);
    expect(rows).toEqual([0, 1, 2]);
  });

  it('shrinks the dots to keep a tall column inside the height', () => {
    const xs = Array.from({ length: 20 }, () => 10);
    const { rows, radius, shown, hidden } = stackDots(xs, 100);
    expect(radius).toBeLessThan(5);
    expect((Math.max(...rows) + 1) * (radius * 2 + 1)).toBeLessThanOrEqual(100);
    expect(shown.every(Boolean)).toBe(true);
    expect(hidden).toBe(0);
  });

  it('caps a column that cannot fit even at the smallest dot, and counts what is left out', () => {
    const xs = Array.from({ length: 50 }, () => 10);
    const { rows, radius, shown, hidden } = stackDots(xs, 20);
    const gap = radius * 2 + 1;
    expect(radius).toBe(MIN_DOT_RADIUS);
    const drawn = rows.filter((_, i) => shown[i]);
    expect(drawn).toHaveLength(Math.floor(20 / gap)); // 7 rows of 2.6
    expect(Math.max(...drawn.map((r) => r + 1)) * gap).toBeLessThanOrEqual(20);
    expect(hidden).toBe(50 - drawn.length);
  });

  it('keeps at least one row, however short the strip', () => {
    const { shown, hidden } = stackDots([10, 10, 10, 30], 0);
    expect(shown).toEqual([true, false, false, true]);
    expect(hidden).toBe(2);
  });
});
