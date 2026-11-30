import { describe, expect, it } from 'vitest';
import type { PriceRange } from '../kalshi/types';
import { finestStep, priceValidity } from './ticks';

const WHOLE_CENTS: PriceRange[] = [{ start: 0, end: 10000, step: 100 }];
const OFFSET: PriceRange[] = [{ start: 50, end: 950, step: 100 }];
const SEPARATE: PriceRange[] = [
  { start: 0, end: 1000, step: 10 },
  { start: 2000, end: 3000, step: 10 },
];
const TAPERED: PriceRange[] = [
  { start: 0, end: 1000, step: 10 },
  { start: 1000, end: 9000, step: 100 },
  { start: 9000, end: 10000, step: 10 },
];

describe('priceValidity', () => {
  it.each([
    ['one band, a whole cent', 4300, 'valid', WHOLE_CENTS],
    ['one band, half a cent', 4350, 'invalid', WHOLE_CENTS],
    ['one band, $0', 0, 'invalid', WHOLE_CENTS],
    ['one band, $1', 10000, 'invalid', WHOLE_CENTS],
    ['tapered, 0.1¢ steps at the low edge', 550, 'valid', TAPERED],
    ['tapered, 0.1¢ off the middle band', 1050, 'invalid', TAPERED],
    ['tapered, 0.1¢ steps at the high edge', 9050, 'valid', TAPERED],
    ['tapered, a shared end point', 1000, 'valid', TAPERED],
    ['a price that is not a whole unit', 4300.5, 'invalid', WHOLE_CENTS],
    ['a band that starts off its own step, on its steps', 150, 'valid', OFFSET],
    ['a band that starts off its own step, on a multiple of the step', 100, 'invalid', OFFSET],
    ['a band that starts off its own step, at its start', 50, 'valid', OFFSET],
    ['an inclusive end no other band shares', 950, 'valid', OFFSET],
    ['an end that is not on the steps', 950, 'invalid', [{ start: 0, end: 950, step: 100 }]],
    ['a price just past the last band', 1050, 'invalid', OFFSET],
    ['a price in a gap between bands, on the steps', 1500, 'invalid', SEPARATE],
    ['a price in the second band', 2500, 'valid', SEPARATE],
  ] as const)('%s: %s is %s', (_label, price, expected, bands) => {
    expect(priceValidity(price, bands)).toBe(expected);
  });

  it('judges no price valid when the bands are unknown: an empty list, or a live message that named price_ranges', () => {
    expect(priceValidity(4300, [])).toBe('unknown');
    expect(priceValidity(4300, null)).toBe('unknown');
  });

  it('treats a band it cannot use as unknown bands, not as a narrower set', () => {
    expect(priceValidity(4300, [{ start: 0, end: 10000, step: 0 }])).toBe('unknown');
    expect(priceValidity(4300, [...WHOLE_CENTS, { start: 5000, end: 4000, step: 100 }])).toBe('unknown');
    expect(priceValidity(4300, [{ start: 0, end: 10000, step: 100.5 }])).toBe('unknown');
    expect(priceValidity(4300, [{ start: 0.5, end: 10000, step: 100 }])).toBe('unknown');
    expect(priceValidity(4300, [{ start: 0, end: 10000.5, step: 100 }])).toBe('unknown');
  });
});

describe('finestStep', () => {
  it('is the smallest step any band holds, or null when the bands are unknown', () => {
    expect(finestStep(WHOLE_CENTS)).toBe(100);
    expect(finestStep(TAPERED)).toBe(10);
    expect(finestStep([])).toBeNull();
    expect(finestStep(null)).toBeNull();
  });

  it('is null when any band can not be used, not the step of the others', () => {
    expect(finestStep([...TAPERED, { start: 0, end: 100, step: 0 }])).toBeNull();
    expect(finestStep([...TAPERED, { start: 500, end: 100, step: 5 }])).toBeNull();
    expect(finestStep([...TAPERED, { start: 0, end: 100, step: 2.5 }])).toBeNull();
  });
});
