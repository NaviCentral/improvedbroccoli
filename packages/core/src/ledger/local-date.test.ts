import { describe, expect, it } from 'vitest';
import { pcLocalDate, pcLocalMidnight } from './local-date';

describe('the PC-local day', () => {
  it('pcLocalDate is the local YYYY-MM-DD of an instant, with the month and the day padded', () => {
    const noon = new Date(2026, 0, 5, 12, 0, 0).getTime();
    expect(pcLocalDate(noon)).toBe('2026-01-05');
    expect(pcLocalDate(new Date(2026, 10, 18, 23, 59, 59, 999).getTime())).toBe('2026-11-18');
  });

  it('pcLocalMidnight is the local midnight that starts the instant\'s day, and is a fixed point', () => {
    const noon = new Date(2026, 10, 18, 12, 34, 56, 789).getTime();
    const midnight = pcLocalMidnight(noon);
    expect(midnight).toBe(new Date(2026, 10, 18).getTime());
    expect(pcLocalMidnight(midnight)).toBe(midnight);
    expect(pcLocalMidnight(midnight - 1)).toBe(new Date(2026, 10, 17).getTime());
  });

  it('the two agree: the midnight of an instant falls on the same local date', () => {
    const t = new Date(2026, 5, 30, 1, 2, 3).getTime();
    expect(pcLocalDate(pcLocalMidnight(t))).toBe(pcLocalDate(t));
  });
});
