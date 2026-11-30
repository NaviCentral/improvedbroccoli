import { describe, expect, it } from 'vitest';
import { chunk, gaps, mergeRange, type Range } from './ranges';

const r = (lo: number, hi: number): Range => ({ lo, hi });

describe('mergeRange', () => {
  it('adds to an empty list', () => {
    expect(mergeRange([], r(5, 9))).toEqual([r(5, 9)]);
  });

  it('keeps separate ranges separate, sorted', () => {
    expect(mergeRange([r(20, 30)], r(1, 5))).toEqual([r(1, 5), r(20, 30)]);
    expect(mergeRange([r(1, 5)], r(20, 30))).toEqual([r(1, 5), r(20, 30)]);
  });

  it('joins overlapping ranges', () => {
    expect(mergeRange([r(1, 10)], r(5, 15))).toEqual([r(1, 15)]);
    expect(mergeRange([r(5, 15)], r(1, 10))).toEqual([r(1, 15)]);
    expect(mergeRange([r(1, 20)], r(5, 8))).toEqual([r(1, 20)]); // contained
  });

  it('joins ranges that touch (the next integer second counts as adjacent)', () => {
    expect(mergeRange([r(1, 10)], r(11, 20))).toEqual([r(1, 20)]);
    expect(mergeRange([r(11, 20)], r(1, 10))).toEqual([r(1, 20)]); // touching from the left
    expect(mergeRange([r(1, 10)], r(12, 20))).toEqual([r(1, 10), r(12, 20)]); // a one-second hole stays
  });

  it('bridges several ranges at once', () => {
    expect(mergeRange([r(1, 3), r(10, 12), r(20, 22), r(40, 50)], r(3, 21))).toEqual([r(1, 22), r(40, 50)]);
  });

  it('sorts stored ranges that arrive out of order', () => {
    expect(mergeRange([r(20, 30), r(1, 5)], r(10, 12))).toEqual([r(1, 5), r(10, 12), r(20, 30)]);
  });

  it('does not mutate its input', () => {
    const input = [r(1, 3), r(10, 12)];
    mergeRange(input, r(2, 11));
    expect(input).toEqual([r(1, 3), r(10, 12)]);
    const unsorted = [r(10, 12), r(1, 3)];
    mergeRange(unsorted, r(20, 21));
    expect(unsorted).toEqual([r(10, 12), r(1, 3)]); // not sorted in place either
  });

  it('rejects an invalid range', () => {
    expect(() => mergeRange([], r(5, 4))).toThrow(RangeError);
    expect(() => mergeRange([], r(1.5, 4))).toThrow(RangeError);
    expect(() => mergeRange([], r(1, 4.5))).toThrow(RangeError);
  });
});

describe('gaps', () => {
  it('returns the whole range when nothing is covered', () => {
    expect(gaps([], r(10, 20))).toEqual([r(10, 20)]);
  });

  it('returns nothing when everything is covered', () => {
    expect(gaps([r(0, 100)], r(10, 20))).toEqual([]);
    expect(gaps([r(10, 20)], r(10, 20))).toEqual([]);
  });

  it('finds the holes between covered ranges', () => {
    expect(gaps([r(12, 14), r(18, 19)], r(10, 22))).toEqual([r(10, 11), r(15, 17), r(20, 22)]);
  });

  it('handles coverage that overhangs either end', () => {
    expect(gaps([r(0, 12)], r(10, 20))).toEqual([r(13, 20)]);
    expect(gaps([r(18, 40)], r(10, 20))).toEqual([r(10, 17)]);
  });

  it('ignores coverage that is entirely outside', () => {
    expect(gaps([r(0, 5), r(30, 40)], r(10, 20))).toEqual([r(10, 20)]);
  });

  it('handles a one-second range', () => {
    expect(gaps([], r(7, 7))).toEqual([r(7, 7)]);
    expect(gaps([r(7, 7)], r(7, 7))).toEqual([]);
  });

  it('agrees with a brute-force check on random inputs', () => {
    let seed = 12345;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    for (let t = 0; t < 300; t++) {
      let covered: Range[] = [];
      for (let i = 0, n = rand(5); i < n; i++) {
        const lo = rand(60);
        covered = mergeRange(covered, r(lo, lo + rand(15)));
      }
      const lo = rand(60);
      const want = r(lo, lo + rand(40));
      const inCovered = (x: number) => covered.some((c) => c.lo <= x && x <= c.hi);
      const missing = new Set<number>();
      for (let x = want.lo; x <= want.hi; x++) if (!inCovered(x)) missing.add(x);
      const fromGaps = new Set<number>();
      for (const g of gaps(covered, want)) for (let x = g.lo; x <= g.hi; x++) fromGaps.add(x);
      expect([...fromGaps].sort((a, b) => a - b)).toEqual([...missing].sort((a, b) => a - b));
    }
  });
});

describe('chunk', () => {
  it('returns one piece when the range is small enough', () => {
    expect(chunk(r(0, 99), 100)).toEqual([r(0, 99)]);
    expect(chunk(r(0, 100), 100)).toEqual([r(0, 100)]);
  });

  it('splits into pieces no wider than maxSpan, with no gap and no overlap', () => {
    const pieces = chunk(r(0, 250), 100);
    expect(pieces).toEqual([r(0, 100), r(101, 201), r(202, 250)]);
    for (const p of pieces) expect(p.hi - p.lo).toBeLessThanOrEqual(100);
  });

  it('handles a one-second range and a zero span', () => {
    expect(chunk(r(5, 5), 100)).toEqual([r(5, 5)]);
    expect(chunk(r(5, 7), 0)).toEqual([r(5, 5), r(6, 6), r(7, 7)]);
  });

  it('rejects a bad span', () => {
    expect(() => chunk(r(0, 10), -1)).toThrow(RangeError);
    expect(() => chunk(r(0, 10), 1.5)).toThrow(RangeError);
  });
});
