import type { AccountPerpPosition, AccountView } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { perpPositionLines } from './perp-position-lines';
import { perpPriceSpec } from './perp-price';

/** `KXBTCPERP` as read on 2026-11-27: a size of 0.0001, a multiplier of 1 and a tick of $0.0001 (kalshi-facts.md). */
const BTC = perpPriceSpec({ contractSize: 100, underlyingMultiplier: 1_000_000, tickSize: 100 })!;

const pos = (p: Partial<AccountPerpPosition>): AccountPerpPosition => ({ ticker: 'KXBTCPERP', subaccount: 0, position: 5, entryPrice: 9_501_200, unrealizedPnl: 0, ...p });
const viewOf = (perpPositions: AccountPerpPosition[] | null): AccountView => ({
  account: 0,
  orders: [],
  ordersCount: 0,
  positions: [],
  readAtMs: 0,
  balance: null,
  perpPositions,
  perpOrders: [],
  perpOrdersCount: 0,
  perpEquity: null,
});

describe('the perp chart’s position lines', () => {
  it('draws a long and a short at the entry as the underlying’s price', () => {
    expect(perpPositionLines(viewOf([pos({})]), 'KXBTCPERP', BTC)).toEqual([
      { key: 'KXBTCPERP:0', price: 95_012, side: 'long', title: 'Long 0.05', label: 'Long 0.05 at 95,012.00' },
    ]);
    expect(perpPositionLines(viewOf([pos({ position: -200, entryPrice: 5_964_300 })]), 'KXBTCPERP', BTC)).toEqual([
      { key: 'KXBTCPERP:0', price: 59_643, side: 'short', title: 'Short 2', label: 'Short 2 at 59,643.00' },
    ]);
  });

  it('draws only the chart’s ticker, one line per subaccount in the view’s order', () => {
    const view = viewOf([pos({ ticker: 'KXETHPERP' }), pos({ subaccount: 0, position: 150 }), pos({ subaccount: 3, position: -1 })]);
    expect(perpPositionLines(view, 'KXBTCPERP', BTC).map((l) => [l.key, l.title])).toEqual([
      ['KXBTCPERP:0', 'Long 1.5'],
      ['KXBTCPERP:3', 'Short 0.01'],
    ]);
  });

  it('draws nothing without the market’s spec, a view or a readable list', () => {
    expect(perpPositionLines(viewOf([pos({})]), 'KXBTCPERP', null)).toEqual([]);
    expect(perpPositionLines(undefined, 'KXBTCPERP', BTC)).toEqual([]);
    expect(perpPositionLines(viewOf(null), 'KXBTCPERP', BTC)).toEqual([]);
  });

  it('skips a flat or malformed entry and keeps the rest', () => {
    const bad = [null, 'x', pos({ position: 0 }), pos({ position: 1.5 }), pos({ entryPrice: 0 }), pos({ entryPrice: Number.NaN }), { ...pos({}), subaccount: undefined }];
    const view = viewOf([...bad, pos({ subaccount: 2 })] as AccountPerpPosition[]);
    expect(perpPositionLines(view, 'KXBTCPERP', BTC).map((l) => l.key)).toEqual(['KXBTCPERP:2']);
  });
});
