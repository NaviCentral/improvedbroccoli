import { describe, expect, it } from 'vitest';
import { crosshairText, formatContract, formatContracts, formatUnderlying, perpPriceSpec, underlyingPrice } from './perp-price';

/** `KXBTCPERP` as read on 2026-11-27: a size of 0.0001, a multiplier of 1 and a tick of $0.0001 (kalshi-facts.md). */
const BTC = perpPriceSpec({ contractSize: 100, underlyingMultiplier: 1_000_000, tickSize: 100 })!;

describe('perp prices', () => {
  it('shows a contract with the tick’s decimals and the underlying with what its tick needs', () => {
    expect(BTC).toEqual({ contractSize: 100, underlyingMultiplier: 1_000_000, contractDecimals: 4, underlyingDecimals: 2 });
    expect(underlyingPrice(5_964_300, BTC)).toBe(59_643);
    expect(formatUnderlying(5_964_300, BTC)).toBe('59,643.00');
    expect(formatContract(5_964_300, BTC)).toBe('$5.9643');
  });

  it('works the underlying out exactly and rounds only at the decimals shown', () => {
    // A size of 3 and a tick of $0.01: the underlying's tick is $0.00333..., so six decimals, rounded half away from zero.
    const thirds = perpPriceSpec({ contractSize: 3_000_000, underlyingMultiplier: 1_000_000, tickSize: 10_000 })!;
    expect(thirds.underlyingDecimals).toBe(6);
    expect(thirds.contractDecimals).toBe(2);
    expect(underlyingPrice(10_000_000, thirds)).toBe(3.333333);
    expect(formatUnderlying(20_000_000, thirds)).toBe('6.666667');
    // A multiplier of 1000 and a $1 tick: the underlying's tick is $0.001; a $9M contract stays exact past 2^53 in the arithmetic.
    const big = perpPriceSpec({ contractSize: 1_000_000, underlyingMultiplier: 1_000_000_000, tickSize: 1_000_000 })!;
    expect(formatUnderlying(9_000_000_000_000, big)).toBe('9,000.000');
  });

  it('has no price for $0, an absent or fractional amount, and no spec for a zero size', () => {
    expect([0, -5, null, undefined, 1.5].map((p) => underlyingPrice(p, BTC))).toEqual([null, null, null, null, null]);
    expect(formatUnderlying(null, BTC)).toBe('—');
    expect(formatUnderlying(5_964_300, null)).toBe('—');
    expect(perpPriceSpec({ contractSize: 0, underlyingMultiplier: 1_000_000, tickSize: 100 })).toBeNull();
  });

  it('shows counts in contracts and the crosshair in both terms', () => {
    expect([151_400, 150, 1, 0, null].map(formatContracts)).toEqual(['1,514', '1.5', '0.01', '0', '—']);
    expect(crosshairText(59_640, BTC)).toBe('59,640.00 · $5.9640 a contract');
    expect(crosshairText(null, BTC)).toBe('');
  });
});
