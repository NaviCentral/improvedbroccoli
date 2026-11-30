import { describe, expect, it } from 'vitest';
import { compareExact, parseExactDecimal, toPlainDecimal } from './decimal';

describe('toPlainDecimal', () => {
  it('writes JSON numbers as plain decimals, exponent forms included', () => {
    expect(toPlainDecimal(84250.5)).toBe('84250.5');
    expect(toPlainDecimal(1e-7)).toBe('0.0000001');
    expect(toPlainDecimal(1.5e21)).toBe('1500000000000000000000');
    expect(toPlainDecimal(-2.25e-3)).toBe('-0.00225');
    expect(toPlainDecimal(0)).toBe('0');
    expect(toPlainDecimal(-0)).toBe('0');
    expect(toPlainDecimal(1)).toBe('1');
  });

  it('accepts decimal strings, tidying zeros, and refuses anything else', () => {
    expect(toPlainDecimal('0.5000')).toBe('0.5');
    expect(toPlainDecimal('007.10')).toBe('7.1');
    expect(toPlainDecimal('-0.000')).toBe('0');
    expect(toPlainDecimal('2.5E3')).toBe('2500');
    for (const bad of ['', ' 1', '1 ', '+1', '.5', '1.', '1e', 'abc', '0x10', '1,000', '1e999999']) expect(toPlainDecimal(bad)).toBeNull();
    for (const bad of [NaN, Infinity, null, undefined, true, {}, []]) expect(toPlainDecimal(bad)).toBeNull();
  });

  it('round-trips every JSON number it writes through the strict parser', () => {
    for (const n of [0.1, 0.07, 1234.5678, 3.0e-5, 99999.99, 7, 1e-10]) {
      const text = toPlainDecimal(n)!;
      expect(parseExactDecimal(text)).not.toBeNull();
      expect(Number(text)).toBe(n);
    }
  });
});

describe('parseExactDecimal', () => {
  it('reads plain decimals exactly', () => {
    expect(parseExactDecimal('84250.5')).toEqual({ units: 842505n, scale: 1 });
    expect(parseExactDecimal('-0.0035')).toEqual({ units: -35n, scale: 4 });
    expect(parseExactDecimal('12')).toEqual({ units: 12n, scale: 0 });
    expect(parseExactDecimal('123456789012345678901234567890.1')).toEqual({ units: 1234567890123456789012345678901n, scale: 1 });
  });

  it('refuses exponents, signs, spaces and partial forms', () => {
    for (const bad of ['1e-7', '+1', ' 1', '1 ', '', '.5', '1.', '-', 'NaN', '1_000']) expect(parseExactDecimal(bad)).toBeNull();
  });
});

describe('compareExact', () => {
  it('compares across scales without floats', () => {
    const d = (t: string) => parseExactDecimal(t)!;
    expect(compareExact(d('0.1'), d('0.10'))).toBe(0);
    expect(compareExact(d('84250.49'), d('84250.5'))).toBeLessThan(0);
    expect(compareExact(d('-1'), d('-1.0001'))).toBeGreaterThan(0);
    expect(compareExact(d('100000000000000000001'), d('100000000000000000000.9'))).toBeGreaterThan(0);
  });
});
