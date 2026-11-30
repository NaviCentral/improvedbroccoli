// Builders the pricing, payoff and track tests share. Imported by tests only (nothing in the app imports this file).
// Every value is invented. Prices in $0.0001 units.

import { expect } from 'vitest';
import type { MarketQuote } from './fair';
import type { Fee } from './fees';
import type { PayoutResult, ProofResult, Valued } from './types';
import { fairProbabilities } from './fair';

export const NOW = 1_800_000_000;
export const DAY = 86_400;
export const PAYS: PayoutResult = { kind: 'pays-one-dollar' };
/** A quadratic fee with a multiplier of 1. */
export const FEE: Valued<Fee> = { kind: 'value', value: { feeType: 'quadratic', multiplier: { units: 1n, scale: 0 }, source: 'series', scheduled: [] } };
export const BANDS = [{ start: 100, end: 9900, step: 100 }];
/** Event and series reads taken just before `NOW`. */
export const ROWS = { eventReadAt: NOW - 10, seriesReadAt: NOW - 10, now: NOW };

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

// ---- The 3-bracket event the payoff tests use: T71 (below 71), B71 (71 to 72), T72 (above 72) ---------------------------------

export interface Strike {
  ticker: string;
  strikeType: string;
  floorStrike: string | null;
  capStrike: string | null;
}

export const keysOf = (strikes: Strike[]) => strikes.map((s) => ({ ticker: s.ticker, strikeType: s.strikeType, floorStrike: s.floorStrike, capStrike: s.capStrike }));

export const T71: Strike = { ticker: 'KXSYNB-T71', strikeType: 'less', floorStrike: null, capStrike: '71' };
export const B71: Strike = { ticker: 'KXSYNB-B71', strikeType: 'between', floorStrike: '71', capStrike: '72' };
export const T72: Strike = { ticker: 'KXSYNB-T72', strikeType: 'greater', floorStrike: '72', capStrike: null };
export const BRACKETS = [B71, T72, T71]; // the event read's order is not the line's order
export const PROVEN: ProofResult = { kind: 'proven', checked: BRACKETS.map((s) => s.ticker), readAt: NOW - 10, keys: keysOf(BRACKETS) };

/** Mids 25.00%, 45.00% and 30.00% along the line; they sum to 1, so the multiplicative method gives them as they are. */
export const bracketFair = () =>
  fairProbabilities({
    rows: ROWS,
    proof: PROVEN,
    markets: [
      { ...T71, payout: PAYS, quote: quoteAt(2500) },
      { ...B71, payout: PAYS, quote: quoteAt(4500) },
      { ...T72, payout: PAYS, quote: quoteAt(3000) },
    ],
    method: 'multiplicative',
  });
