import { describe, expect, it } from 'vitest';
import { fitFactor, parseZoomChoice, stepZoom } from './zoom';

describe('the page zoom', () => {
  it('fits the 1920x1000 layout to the window, within 0.8 to 2', () => {
    expect(fitFactor(1920, 1000)).toBe(1);
    expect([fitFactor(2560, 1340), fitFactor(2565, 1340)]).toEqual([1.33, 1.33]); // rounded down, so the layout always fits
    expect(fitFactor(2560, 1000)).toBe(1);
    expect(fitFactor(800, 400)).toBe(0.8);
    expect(fitFactor(9000, 9000)).toBe(2);
  });

  it('steps by a tenth and stops at the ends', () => {
    expect(stepZoom(1.33, 1)).toBe(1.43);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(2, 1)).toBe(2);
    expect(stepZoom(0.8, -1)).toBe(0.8);
  });

  it('reads a stored choice, and falls back to fit for anything else', () => {
    expect(parseZoomChoice('1.2')).toBe(1.2);
    expect(parseZoomChoice('fit')).toBe('fit');
    for (const bad of [null, undefined, '', 'x', '5', '0.1', 'NaN']) expect(parseZoomChoice(bad)).toBe('fit');
  });
});
