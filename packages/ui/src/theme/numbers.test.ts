import { describe, expect, it } from 'vitest';
import { formatSigned, MINUS } from './numbers';

describe('formatSigned', () => {
  it('writes a negative number with the minus sign, never the hyphen', () => {
    expect(formatSigned(-1.5, 2)).toBe(`${MINUS}1.50`);
    expect(formatSigned(-3, 0)).not.toContain('-');
  });

  it('adds a plus sign to a positive number only when asked', () => {
    expect(formatSigned(2, 1)).toBe('2.0');
    expect(formatSigned(2, 1, { plus: true })).toBe('+2.0');
  });

  it('gives no sign to a value that rounds to zero', () => {
    expect(formatSigned(-0.004, 2)).toBe('0.00');
    expect(formatSigned(0.004, 2, { plus: true })).toBe('0.00');
    expect(formatSigned(0, 0, { plus: true })).toBe('0');
  });
});
