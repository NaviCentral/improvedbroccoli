import { describe, expect, it } from 'vitest';
import { fitBasis, MAX_REFITS, refitAfterFrame } from './chart-fit';

const MIN = 60;
const T = 1_800_000_000 - (1_800_000_000 % 900);
/** `n` points a period apart, the newest at `last`. */
const points = (n: number, last = T, period = 15 * MIN) => Array.from({ length: n }, (_, i) => ({ time: last - (n - 1 - i) * period }));

describe('the check a frame after a fit', () => {
  it('fits again when the chart holds fewer points than the fit was made on', () => {
    expect(refitAfterFrame(fitBasis(points(959)), fitBasis(points(2)), 0)).toBe(true);
  });

  it('fits again when history landed to the left of a fit made on the newest points', () => {
    expect(refitAfterFrame(fitBasis(points(1)), fitBasis(points(960)), 0)).toBe(true);
  });

  it('fits again when a new point was added on the right', () => {
    expect(refitAfterFrame(fitBasis(points(959)), fitBasis(points(960, T + 15 * MIN)), 0)).toBe(true);
  });

  it('fits again when the window shifted by one point, with the same count', () => {
    expect(refitAfterFrame(fitBasis(points(960)), fitBasis(points(960, T + 15 * MIN)), 0)).toBe(true);
    expect(refitAfterFrame(fitBasis(points(960)), fitBasis(points(960, T - 15 * MIN)), 0)).toBe(true);
  });

  it('fits again when the oldest point was dropped and a newer one added, with the same count', () => {
    const held = points(960);
    const shifted = [...held.slice(1), { time: T + 15 * MIN }];
    expect(shifted).toHaveLength(held.length);
    expect(refitAfterFrame(fitBasis(held), fitBasis(shifted), 0)).toBe(true);
  });

  it('fits again when only the newest point differs, with the same count and oldest point', () => {
    const held = points(960);
    expect(refitAfterFrame(fitBasis(held), fitBasis([...held.slice(0, -1), { time: held.at(-1)!.time + 15 * MIN }]), 0)).toBe(true);
  });

  it('fits again when only the oldest point differs, or only the count (a point filled a gap in the middle)', () => {
    const held = points(960);
    expect(refitAfterFrame(fitBasis(held), fitBasis([{ time: held[0]!.time - MIN }, ...held.slice(1)]), 0)).toBe(true);
    expect(refitAfterFrame(fitBasis(held), fitBasis([...held.slice(0, 5), { time: held[4]!.time + 1 }, ...held.slice(5)]), 0)).toBe(true);
  });

  it('keeps a fit whose points did not change, or a chart that holds nothing', () => {
    expect(refitAfterFrame(fitBasis(points(959)), fitBasis(points(959)), 0)).toBe(false);
    expect(refitAfterFrame(fitBasis(points(959)), fitBasis([]), 0)).toBe(false);
  });

  it(`gives up after ${MAX_REFITS} fits in a row, so points that change every frame cannot keep it going`, () => {
    expect(refitAfterFrame(fitBasis(points(959)), fitBasis(points(2)), MAX_REFITS - 1)).toBe(true);
    expect(refitAfterFrame(fitBasis(points(959)), fitBasis(points(2)), MAX_REFITS)).toBe(false);
  });
});
