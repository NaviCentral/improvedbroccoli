import { describe, expect, it } from 'vitest';
import { quoteAt } from './pricing-test-support';
import { bracketBins, strikeEnds, thresholdBins } from './bins';
import { thresholdView, type ThresholdMarket } from './threshold';

// Invented values only.

const strikes = (strikeType: string, floorStrike: string | null, capStrike: string | null, probability: number) => ({
  strikeType,
  floorStrike,
  capStrike,
  unreadable: [] as string[],
  probability,
});

describe('bracketBins', () => {
  it('orders the markets along the line, whatever order they come in, with the tails open', () => {
    const bins = bracketBins([
      strikes('greater', '76', null, 0.1),
      strikes('between', '73', '74', 0.3),
      strikes('less', null, '71', 0.2),
      strikes('between', '71', '72.5', 0.4),
    ]);
    expect(bins).toEqual([
      { lo: null, hi: 71, p: 0.2 },
      { lo: 71, hi: 72.5, p: 0.4 },
      { lo: 73, hi: 74, p: 0.3 },
      { lo: 76, hi: null, p: 0.1 },
    ]);
  });

  it('is null when a market has no numeric bounds, or its strikes are marked unreadable', () => {
    expect(bracketBins([strikes('between', 'abc', '2', 0.5)])).toBeNull();
    expect(bracketBins([{ ...strikes('between', '1', '2', 0.5), unreadable: ['floor_strike'] }])).toBeNull();
  });

  it('is null when a bound is exact text but not a finite number, on either end and in either tail', () => {
    // Plain decimal text that is exact for the pricing core but is not a finite number as a float.
    const HUGE = '1'.padEnd(401, '0');
    expect(bracketBins([strikes('between', '1', HUGE, 0.5)])).toBeNull();
    expect(bracketBins([strikes('between', `-${HUGE}`, '1', 0.5)])).toBeNull();
    expect(bracketBins([strikes('greater', HUGE, null, 0.5)])).toBeNull();
    expect(bracketBins([strikes('less', null, HUGE, 0.5)])).toBeNull();
    // One bad market spoils the whole list: a bin missing from a distribution would not add up to 1.
    expect(bracketBins([strikes('between', '1', '2', 0.5), strikes('between', '2', HUGE, 0.5)])).toBeNull();
  });
});

describe('strikeEnds', () => {
  const fields = (strikeType: string | null, floorStrike: string | null, capStrike: string | null, unreadable: string[] = []) => ({ strikeType, floorStrike, capStrike, unreadable });
  // Plain decimal text that is exact for the pricing core but is not a finite number as a float.
  const HUGE = '1'.padEnd(401, '0');

  it("gives a market's own floor and cap, null for an open end", () => {
    expect(strikeEnds(fields('between', '71', '72.5'))).toEqual({ lo: 71, hi: 72.5 });
    expect(strikeEnds(fields('less', null, '5'))).toEqual({ lo: null, hi: 5 });
    expect(strikeEnds(fields('greater', '70', null))).toEqual({ lo: 70, hi: null });
  });

  it('gives null for both when the market has no numeric bounds', () => {
    expect(strikeEnds(fields('between', 'abc', '2'))).toEqual({ lo: null, hi: null });
    expect(strikeEnds(fields('between', '1', '2', ['floor_strike']))).toEqual({ lo: null, hi: null });
  });

  it('gives null for both when either bound is not a finite number, so a bad end is not read as an open tail', () => {
    expect(strikeEnds(fields('between', '1', HUGE))).toEqual({ lo: null, hi: null });
    expect(strikeEnds(fields('between', `-${HUGE}`, '1'))).toEqual({ lo: null, hi: null });
    expect(strikeEnds(fields('greater', HUGE, null))).toEqual({ lo: null, hi: null });
    expect(strikeEnds(fields('less', null, HUGE))).toEqual({ lo: null, hi: null });
  });
});

describe('thresholdBins', () => {
  const market = (ticker: string, strikeType: string, bound: string, mid: number): ThresholdMarket => ({
    ticker,
    strikeType,
    floorStrike: bound,
    capStrike: null,
    customStrike: null,
    unreadable: [],
    payout: { kind: 'pays-one-dollar' },
    quote: quoteAt(mid),
  });

  it('leaves out the empty bin between duplicate markets, and keeps the open tails', () => {
    const NOW = 1_800_000_000;
    const view = thresholdView({
      rows: { eventReadAt: NOW, seriesReadAt: NOW, now: NOW },
      mutuallyExclusive: false,
      skipped: 0,
      markets: [market('A', 'greater', '10', 7000), market('B', 'greater', '10', 7000), market('C', 'greater', '20', 3000)],
    });
    if (view === null || view.distribution.kind !== 'value') throw new Error('expected a distribution');
    expect(thresholdBins(view.distribution.value)).toEqual([
      { lo: null, hi: 10, p: expect.closeTo(0.3, 9) },
      { lo: 10, hi: 20, p: expect.closeTo(0.4, 9) },
      { lo: 20, hi: null, p: expect.closeTo(0.3, 9) },
    ]);
  });

  it('is null when a bound is exact text but not a finite number', () => {
    const NOW = 1_800_000_000;
    // Plain decimal text that is exact for the pricing core but is not a finite number as a float.
    const HUGE = '1'.padEnd(401, '0');
    const view = thresholdView({
      rows: { eventReadAt: NOW, seriesReadAt: NOW, now: NOW },
      mutuallyExclusive: false,
      skipped: 0,
      markets: [market('A', 'greater', '10', 7000), market('B', 'greater', HUGE, 3000)],
    });
    if (view === null || view.distribution.kind !== 'value') throw new Error('expected a distribution');
    expect(thresholdBins(view.distribution.value)).toBeNull();
  });
});
