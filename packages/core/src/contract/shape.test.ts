import { describe, expect, it } from 'vitest';
import { shapeDifference } from './shape';

describe('shapeDifference', () => {
  it('matches values of the same shape whatever their numbers and words', () => {
    expect(shapeDifference({ a: 1, b: 'x', c: null, d: [{ e: true }] }, { d: [{ e: false }], c: null, b: 'y', a: 2 })).toBeUndefined();
  });

  it('names the first path whose kind differs', () => {
    expect(shapeDifference({ a: { b: 1 } }, { a: { b: '1' } })).toBe('$.a.b: number vs string');
    expect(shapeDifference({ a: null }, { a: 0 })).toBe('$.a: null vs number');
    expect(shapeDifference([], {})).toBe('$: array vs object');
  });

  it('names the keys only one side has, and ignores keys holding undefined', () => {
    expect(shapeDifference({ a: 1, b: 2 }, { a: 1, c: 2 })).toBe('$: keys only in the first: b; only in the second: c');
    expect(shapeDifference({ a: 1, b: undefined }, { a: 1 })).toBeUndefined();
  });

  it('compares the variant fields by value', () => {
    expect(shapeDifference({ result: { kind: 'placed' } }, { result: { kind: 'refused' } })).toBe("$.result.kind: 'placed' vs 'refused'");
    expect(shapeDifference({ type: 'account-state' }, { type: 'account-state' })).toBeUndefined();
    expect(shapeDifference({ side: 'yes', action: 'buy', how: 'filled' }, { side: 'no', action: 'buy', how: 'filled' })).toBe("$.side: 'yes' vs 'no'");
  });

  it('never matches a missing message: nothing on either side is a difference', () => {
    expect(shapeDifference(undefined, { a: 1 })).toBe('$: nothing from the first');
    expect(shapeDifference({ a: 1 }, undefined)).toBe('$: nothing from the second');
    expect(shapeDifference(undefined, undefined)).toBe('$: nothing from the first, nothing from the second');
  });

  it('lets an empty array match any array, and compares the first items of two lists', () => {
    expect(shapeDifference({ orders: [] }, { orders: [{ price: 1 }] })).toBeUndefined();
    expect(shapeDifference({ orders: [{ price: 1 }] }, { orders: [{ price: '1' }] })).toBe('$.orders[0].price: number vs string');
  });
});
