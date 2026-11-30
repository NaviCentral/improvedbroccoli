import { describe, expect, it } from 'vitest';
import { LONE_ASK_CAP, LONE_BID_FLOOR, ladderMid } from './ladder-mid';

describe('ladderMid', () => {
  it('the constants are 90% and 10% in $0.0001 units', () => {
    expect(LONE_BID_FLOOR).toBe(9000);
    expect(LONE_ASK_CAP).toBe(1000);
  });

  it('two sides: the middle, locked included', () => {
    expect(ladderMid(4000, 4600)).toBe(4300);
    expect(ladderMid(5000, 5000)).toBe(5000);
  });

  it('a crossed quote has none', () => {
    expect(ladderMid(5100, 5000)).toBeNull();
  });

  it('a lone bid pins the price from 9000 up: halfway to $1; 8999 has none', () => {
    expect(ladderMid(9000, null)).toBe(9500);
    expect(ladderMid(9500, null)).toBe(9750);
    expect(ladderMid(8999, null)).toBeNull();
  });

  it('a lone ask pins the price to 1000 and below: half of it; 1001 has none', () => {
    expect(ladderMid(null, 1000)).toBe(500);
    expect(ladderMid(null, 500)).toBe(250);
    expect(ladderMid(null, 1001)).toBeNull();
  });

  it('no side has none', () => {
    expect(ladderMid(null, null)).toBeNull();
  });
});
