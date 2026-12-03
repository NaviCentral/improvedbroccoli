import { describe, expect, it } from 'vitest';
import { sma } from './average';

describe('sma', () => {
  it('is the mean of the last `length` values, none before it has that many (worked by hand)', () => {
    // (1+2+3)/3 = 2, (2+3+4)/3 = 3, (3+4+8)/3 = 5, (4+8+9)/3 = 7.
    expect(sma([1, 2, 3, 4, 8, 9], 3)).toEqual([null, null, 2, 3, 5, 7]);
    expect(sma([5, 7], 1)).toEqual([5, 7]);
    expect(sma([5, 7], 3)).toEqual([null, null]);
    expect(sma([], 3)).toEqual([]);
  });

  it("matches StockCharts ChartSchool's worked example (Moving Averages - Simple and Exponential: closes 11 to 17, a 5-day SMA)", () => {
    // https://chartschool.stockcharts.com/table-of-contents/technical-indicators-and-overlays/technical-overlays/moving-averages-simple-and-exponential
    expect(sma([11, 12, 13, 14, 15, 16, 17], 5)).toEqual([null, null, null, null, 13, 14, 15]);
  });

  it('takes no length that is not a whole number of at least 1', () => {
    expect(sma([1, 2, 3], 0)).toEqual([null, null, null]);
    expect(sma([1, 2, 3], 1.5)).toEqual([null, null, null]);
  });

  it('gives over the first bars what it gives there over all of them, and its last value along a long series is the mean of its last twenty', () => {
    const values = Array.from({ length: 5000 }, (_, i) => 100_000 + Math.sin(i / 7) * 1234.5678 + i * 0.001);
    const all = sma(values, 20);
    expect(sma(values.slice(0, 1234), 20)).toEqual(all.slice(0, 1234));
    // The last value against a sum of its own twenty.
    const last = values.slice(-20).reduce((a, b) => a + b, 0) / 20;
    expect(all[4999]).toBeCloseTo(last, 6);
  });
});
