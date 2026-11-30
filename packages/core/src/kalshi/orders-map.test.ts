import { describe, expect, it } from 'vitest';
import { countText, priceText, toBookOrder, type OrderAction, type OrderSide } from './orders-map';

describe('toBookOrder: the YES book', () => {
  it('buy yes is a bid at the same price', () => {
    expect(toBookOrder({ side: 'yes', action: 'buy', price: 5600 })).toEqual({ bookSide: 'bid', yesPrice: 5600 });
  });

  it('sell yes is an ask at the same price', () => {
    expect(toBookOrder({ side: 'yes', action: 'sell', price: 5600 })).toEqual({ bookSide: 'ask', yesPrice: 5600 });
  });

  it('buy no is an ask at the complement price', () => {
    expect(toBookOrder({ side: 'no', action: 'buy', price: 4400 })).toEqual({ bookSide: 'ask', yesPrice: 5600 });
  });

  it('sell no is a bid at the complement price', () => {
    expect(toBookOrder({ side: 'no', action: 'sell', price: 4400 })).toEqual({ bookSide: 'bid', yesPrice: 5600 });
  });

  it('keeps the edges of the price range', () => {
    expect(toBookOrder({ side: 'yes', action: 'buy', price: 1 })).toEqual({ bookSide: 'bid', yesPrice: 1 });
    expect(toBookOrder({ side: 'yes', action: 'buy', price: 9999 })).toEqual({ bookSide: 'bid', yesPrice: 9999 });
    expect(toBookOrder({ side: 'no', action: 'buy', price: 1 })).toEqual({ bookSide: 'ask', yesPrice: 9999 });
    expect(toBookOrder({ side: 'no', action: 'sell', price: 9999 })).toEqual({ bookSide: 'bid', yesPrice: 1 });
  });

  it('the complement of a complement is the price, and the NO side mirrors the YES side', () => {
    for (const p of [1, 2, 4999, 5000, 5001, 9998, 9999]) {
      const yes = toBookOrder({ side: 'yes', action: 'buy', price: p });
      const noSell = toBookOrder({ side: 'no', action: 'sell', price: 10000 - p });
      expect(noSell).toEqual(yes); // selling NO at 1 - p is buying YES at p
      const yesSell = toBookOrder({ side: 'yes', action: 'sell', price: p });
      const noBuy = toBookOrder({ side: 'no', action: 'buy', price: 10000 - p });
      expect(noBuy).toEqual(yesSell);
    }
  });

  it.each([0, -1, 10000, 10001, 55.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, 2 ** 60])('refuses the price %s', (price) => {
    for (const side of ['yes', 'no'] as OrderSide[]) {
      for (const action of ['buy', 'sell'] as OrderAction[]) {
        expect(() => toBookOrder({ side, action, price })).toThrow(RangeError);
      }
    }
  });

  it('refuses a price that is not a number', () => {
    expect(() => toBookOrder({ side: 'yes', action: 'buy', price: '5600' as unknown as number })).toThrow(RangeError);
    expect(() => toBookOrder({ side: 'yes', action: 'buy', price: undefined as unknown as number })).toThrow(RangeError);
  });

  it('refuses a side or an action it does not know', () => {
    expect(() => toBookOrder({ side: 'bid' as unknown as OrderSide, action: 'buy', price: 5000 })).toThrow(RangeError);
    expect(() => toBookOrder({ side: 'yes', action: 'bid' as unknown as OrderAction, price: 5000 })).toThrow(RangeError);
    expect(() => toBookOrder({ side: 'yes', action: undefined as unknown as OrderAction, price: 5000 })).toThrow(RangeError);
  });
});

describe('priceText', () => {
  it('writes fixed-point dollars with four places', () => {
    expect(priceText(5600)).toBe('0.5600');
    expect(priceText(1)).toBe('0.0001');
    expect(priceText(9999)).toBe('0.9999');
    expect(priceText(10)).toBe('0.0010');
    expect(priceText(100)).toBe('0.0100');
    expect(priceText(1000)).toBe('0.1000');
    expect(priceText(5000)).toBe('0.5000');
  });

  it.each([0, -1, 10000, 10001, 1.5, 0.0001, NaN, Infinity, -Infinity, 2 ** 60])('refuses %s', (units) => {
    expect(() => priceText(units)).toThrow(RangeError);
  });

  it('refuses what is not a number', () => {
    expect(() => priceText('5600' as unknown as number)).toThrow(RangeError);
    expect(() => priceText(undefined as unknown as number)).toThrow(RangeError);
  });
});

describe('countText', () => {
  it('writes fixed-point counts with two places', () => {
    expect(countText(100)).toBe('1.00');
    expect(countText(1)).toBe('0.01');
    expect(countText(9)).toBe('0.09');
    expect(countText(10)).toBe('0.10');
    expect(countText(99)).toBe('0.99');
    expect(countText(101)).toBe('1.01');
    expect(countText(12345)).toBe('123.45');
    expect(countText(1_000_000)).toBe('10000.00');
  });

  it('is exact for the largest safe integer', () => {
    expect(countText(Number.MAX_SAFE_INTEGER)).toBe('90071992547409.91');
  });

  it.each([0, -1, -100, 1.5, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, 2 ** 60])('refuses %s', (units) => {
    expect(() => countText(units)).toThrow(RangeError);
  });

  it('refuses what is not a number', () => {
    expect(() => countText('100' as unknown as number)).toThrow(RangeError);
    expect(() => countText(undefined as unknown as number)).toThrow(RangeError);
  });
});
