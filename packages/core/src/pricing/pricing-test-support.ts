// Builders the pricing and track tests share. Imported by tests only (nothing in the app imports this file).
// Every value is invented. Prices in $0.0001 units.

import { expect } from 'vitest';
import type { MarketQuote } from './fair';
import type { PayoutResult } from './types';

export const NOW = 1_800_000_000;
export const PAYS: PayoutResult = { kind: 'pays-one-dollar' };

/** The tolerance for shown numbers. */
export const CLOSE = 1e-6;

export function expectClose(actual: readonly number[], expected: readonly number[]): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((v, i) => expect(Math.abs(v - (expected[i] ?? NaN))).toBeLessThanOrEqual(CLOSE));
}

/** A market's quote from a bid, an ask and a last trade (null for an empty side or no trade). */
export function quote(bid: number | null, ask: number | null, lastTrade: number | null = null, extra: Partial<MarketQuote> = {}): MarketQuote {
  return { status: 'active', bookLive: true, bid, ask, lastTrade, ...extra };
}

/** A live quote whose mid is exactly `price` (a spread of 50 on each side of it, one cent in all). */
export const quoteAt = (price: number): MarketQuote => ({ status: 'active', bookLive: true, bid: price - 50, ask: price + 50, lastTrade: null });

/** A seeded generator (mulberry32), so a failure can be replayed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
