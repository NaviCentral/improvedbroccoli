import { describe, expect, it } from 'vitest';
import {
  MONEY_SCALE,
  checkedAdd,
  checkedCost,
  checkedMultiply,
  formatDecimal,
  parseDecimal,
  parseMoney,
  parseOptional,
  parsePrice,
  parseQuantity,
} from './money';

describe('parseDecimal', () => {
  it('parses prices to $0.0001 units', () => {
    expect(parsePrice('0.6300')).toBe(6300);
    expect(parsePrice('1.0000')).toBe(10000);
    expect(parsePrice('0.0001')).toBe(1);
    expect(parsePrice('0')).toBe(0);
  });

  it('pads short fractions and accepts a bare dot-less integer', () => {
    expect(parsePrice('0.5')).toBe(5000);
    expect(parsePrice('1')).toBe(10000);
  });

  it('parses quantities to 0.01 units', () => {
    expect(parseQuantity('13779.11')).toBe(1377911);
    expect(parseQuantity('1.00')).toBe(100);
  });

  it('parses money to $0.000001 units', () => {
    expect(parseMoney('0.012345')).toBe(12345);
  });

  it('avoids float error on classic problem values', () => {
    // 0.07 * 100 === 7.000000000000001 as a float.
    expect(parseDecimal('0.07', 2)).toBe(7);
    expect(parseDecimal('1.15', 2)).toBe(115);
  });

  it('handles negatives, and never returns negative zero', () => {
    expect(parsePrice('-0.0250')).toBe(-250);
    expect(Object.is(parsePrice('-0'), 0)).toBe(true);
    expect(Object.is(parsePrice('-0.0000'), 0)).toBe(true);
  });

  it('accepts trailing zeros past the scale but not real digits', () => {
    expect(parsePrice('0.630000')).toBe(6300);
    expect(() => parsePrice('0.63001')).toThrow(RangeError);
  });

  it('rejects anything that is not a plain decimal', () => {
    for (const bad of ['', 'abc', '1e3', '0x10', '1,5', '--1', '.', ' ']) {
      expect(() => parsePrice(bad)).toThrow(RangeError);
    }
    expect(() => parsePrice(5 as unknown as string)).toThrow(TypeError);
  });

  it('rejects values that do not fit a safe integer', () => {
    expect(() => parseDecimal('99999999999999999999', 4)).toThrow(RangeError);
  });
});

describe('parseOptional', () => {
  it('turns missing values into null', () => {
    expect(parseOptional(null, parsePrice)).toBeNull();
    expect(parseOptional(undefined, parsePrice)).toBeNull();
    expect(parseOptional('', parsePrice)).toBeNull();
    expect(parseOptional('0.0100', parsePrice)).toBe(100);
  });
});

describe('formatDecimal', () => {
  it('round-trips', () => {
    for (const text of ['0.6300', '1.0000', '0.0001', '12.5000']) {
      expect(formatDecimal(parsePrice(text), 4)).toBe(text);
    }
    expect(formatDecimal(1377911, 2)).toBe('13779.11');
    expect(formatDecimal(-250, 4)).toBe('-0.0250');
    expect(formatDecimal(5, 4)).toBe('0.0005');
    expect(formatDecimal(7, 0)).toBe('7');
  });
});

describe('the edges that matter for a cap', () => {
  it('refuses a scale that is not a whole number from 0 to 15, in both directions', () => {
    for (const bad of [NaN, -1, 1.5, 16, Infinity]) {
      expect(() => parseDecimal('5', bad)).toThrow(RangeError);
      expect(() => formatDecimal(5, bad)).toThrow(RangeError);
    }
    expect(parseDecimal('5', 0)).toBe(5);
    expect(parseDecimal('5', 15)).toBe(5_000_000_000_000_000);
  });

  it('refuses extra decimals wherever the non-zero digit is, and never rounds to -0', () => {
    expect(() => parsePrice('0.630001')).toThrow(RangeError);
    expect(() => parsePrice('0.62999')).toThrow(RangeError);
    expect(() => parsePrice('-0.00001')).toThrow(RangeError);
    expect(parsePrice('0.630000')).toBe(6300);
  });

  it('accepts the largest safe integer and refuses one past it, either sign', () => {
    expect(parseDecimal('9007199254740991', 0)).toBe(9007199254740991);
    expect(() => parseDecimal('9007199254740992', 0)).toThrow(RangeError);
    expect(() => parseDecimal('-9007199254740992', 0)).toThrow(RangeError);
    expect(parseDecimal('-9007199254740991', 0)).toBe(-9007199254740991);
  });

  it('refuses text that is not a plain decimal', () => {
    for (const bad of ['+1', '1.2.3', '-', '.5', '', 'abc', '1e3', '0x10', '1,000']) {
      expect(() => parsePrice(bad)).toThrow(RangeError);
    }
  });

  it('keeps the current, pinned reading of padded text and a trailing dot', () => {
    expect(parsePrice(' 1 ')).toBe(10000);
    expect(parsePrice(' 1')).toBe(10000); // trim() takes Unicode spaces too
    expect(parsePrice('1.')).toBe(10000);
  });

  it('reads zero as zero, never as missing', () => {
    expect(parseOptional('0', parsePrice)).toBe(0);
    expect(parseOptional('0.0000', parsePrice)).toBe(0);
    expect(parseOptional(null, parsePrice)).toBeNull();
    expect(parseOptional(undefined, parsePrice)).toBeNull();
  });

  it('formats zero, negatives and the scales at the ends, and refuses what is not a safe integer', () => {
    expect(formatDecimal(0, 4)).toBe('0.0000');
    expect(formatDecimal(-0, 4)).toBe('0.0000');
    expect(formatDecimal(-6300, 4)).toBe('-0.6300');
    expect(formatDecimal(7, 0)).toBe('7');
    expect(formatDecimal(12345, 6)).toBe('0.012345');
    for (const bad of [NaN, 1.5, Infinity, 2 ** 53]) expect(() => formatDecimal(bad, 4)).toThrow(RangeError);
  });

  it('round-trips negative values', () => {
    for (const t of ['-0.6300', '-12.0000']) expect(formatDecimal(parsePrice(t), 4)).toBe(t);
  });
});

const MAX = Number.MAX_SAFE_INTEGER;
const UNUSABLE: unknown[] = [
  NaN, Infinity, -Infinity, -1, -MAX, -0.5, 0.5, 1.5, MAX + 1, 1e300, null, undefined, '5', '', true, {}, [], 5n, new Number(5),
];

describe('checkedAdd (a cost sum)', () => {
  it('adds usable amounts', () => {
    expect(checkedAdd(2, 3)).toEqual({ ok: true, value: 5 });
    expect(checkedAdd(0, 0)).toEqual({ ok: true, value: 0 });
    expect(checkedAdd(6300, 1377911)).toEqual({ ok: true, value: 1384211 });
  });

  it('refuses every unusable input, on either side', () => {
    for (const bad of UNUSABLE) {
      expect(checkedAdd(bad, 1)).toEqual({ ok: false });
      expect(checkedAdd(1, bad)).toEqual({ ok: false });
      expect(checkedAdd(bad, bad)).toEqual({ ok: false });
    }
  });

  it('accepts a result at the safe-integer limit and refuses one just past it', () => {
    expect(checkedAdd(MAX, 0)).toEqual({ ok: true, value: MAX });
    expect(checkedAdd(MAX - 1, 1)).toEqual({ ok: true, value: MAX });
    expect(checkedAdd(MAX, 1)).toEqual({ ok: false });
    expect(checkedAdd(1, MAX)).toEqual({ ok: false });
    expect(checkedAdd(MAX, MAX)).toEqual({ ok: false });
  });

  it('refuses an input just past the limit, whatever the other side is (a 0 does not excuse it)', () => {
    expect(checkedAdd(MAX + 1, 0)).toEqual({ ok: false });
    expect(checkedAdd(0, MAX + 1)).toEqual({ ok: false });
  });

  it('never returns a negative zero', () => {
    const r = checkedAdd(-0, -0);
    expect(r.ok && Object.is(r.value, 0)).toBe(true);
  });
});

describe('checkedMultiply (a count times a price)', () => {
  it('multiplies, quantity in 0.01 units by price in $0.0001 units giving $0.000001 units', () => {
    expect(checkedMultiply(100, 6300)).toEqual({ ok: true, value: 630000 }); // 1 contract at $0.63 is $0.63
    expect(checkedMultiply(1377911, 5000)).toEqual({ ok: true, value: 6889555000 });
    expect(checkedMultiply(0, 6300)).toEqual({ ok: true, value: 0 });
    expect(checkedMultiply(6300, 0)).toEqual({ ok: true, value: 0 });
    expect(checkedMultiply(1, MAX)).toEqual({ ok: true, value: MAX });
  });

  it('refuses every unusable input, on either side', () => {
    for (const bad of UNUSABLE) {
      expect(checkedMultiply(bad, 2)).toEqual({ ok: false });
      expect(checkedMultiply(2, bad)).toEqual({ ok: false });
      expect(checkedMultiply(bad, bad)).toEqual({ ok: false });
    }
  });

  it('refuses a product past the safe-integer limit, and accepts one at it', () => {
    expect(checkedMultiply(2, MAX)).toEqual({ ok: false });
    expect(checkedMultiply(MAX, 2)).toEqual({ ok: false });
    expect(checkedMultiply(94906266, 94906266)).toEqual({ ok: false }); // just past 2^53
    expect(checkedMultiply(94906265, 94906265)).toEqual({ ok: true, value: 94906265 * 94906265 });
    expect(checkedMultiply(MAX + 1, 1)).toEqual({ ok: false });
    expect(checkedMultiply(1, MAX + 1)).toEqual({ ok: false });
    expect(checkedMultiply(0, MAX + 1)).toEqual({ ok: false });
    expect(checkedMultiply(MAX + 1, 0)).toEqual({ ok: false });
  });

  it('refuses a zero times an unusable amount (a zero does not excuse it)', () => {
    expect(checkedMultiply(0, NaN)).toEqual({ ok: false });
    expect(checkedMultiply(0, Infinity)).toEqual({ ok: false });
    expect(checkedMultiply(0, -1)).toEqual({ ok: false });
    expect(checkedMultiply(0, 1e300)).toEqual({ ok: false });
    expect(checkedMultiply(0, 0.5)).toEqual({ ok: false });
    expect(checkedMultiply(NaN, 0)).toEqual({ ok: false });
  });

  it('never returns a negative zero', () => {
    const r = checkedMultiply(-0, 5);
    expect(r.ok && Object.is(r.value, 0)).toBe(true);
  });
});

describe('checkedCost (an order cost, in $0.000001 units)', () => {
  it('is the quantity (0.01 units) times the price ($0.0001 units)', () => {
    expect(checkedCost(100, 9999)).toEqual({ ok: true, value: 999900 }); // 1 contract at $0.9999 is $0.9999
    expect(checkedCost(100, 6300)).toEqual({ ok: true, value: 630000 });
    expect(checkedCost(1, 1)).toEqual({ ok: true, value: 1 }); // 0.01 contract at $0.0001
  });

  it('is in the unit the caps use: a $10 cap is 10,000,000', () => {
    expect(parseMoney('10')).toBe(10_000_000);
    expect(parseMoney('10')).toBe(10 * 10 ** MONEY_SCALE);
    // 20 contracts at $0.5000 is exactly the $10 cap
    expect(checkedCost(2000, 5000)).toEqual({ ok: true, value: parseMoney('10') });
  });

  it('refuses what checkedMultiply refuses', () => {
    for (const bad of UNUSABLE) {
      expect(checkedCost(bad, 100)).toEqual({ ok: false });
      expect(checkedCost(100, bad)).toEqual({ ok: false });
    }
    expect(checkedCost(MAX, 2)).toEqual({ ok: false });
  });
});
