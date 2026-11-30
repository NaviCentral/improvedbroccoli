import type { PerpView } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { leverageText, percentOf, perpHeader, perpMarketNote } from './perp-header';
import { perpPriceSpec } from './perp-price';

const NOW = Date.parse('2026-11-27T15:00:00Z');
const BTC: PerpView = {
  ticker: 'KXBTCPERP',
  title: '0.0001 BTC',
  assetClass: 'Crypto',
  status: 'active',
  contractSize: 100,
  underlyingMultiplier: 1_000_000,
  tickSize: 100,
  bid: 5_964_000,
  ask: 5_966_000,
  lastPrice: 5_965_000,
  bidSize: 1_000,
  askSize: 500,
  settlementMark: { price: 5_964_300, tsMs: NOW },
  liquidationMark: { price: 5_964_500, tsMs: NOW },
  referencePrice: { price: 5_963_900, tsMs: null },
  leverageEstimate: '6.2745',
  leverageEstimates: [
    { notionalDollars: 1_000, leverage: '6.27' },
    { notionalDollars: 1_000_000, leverage: '6.11' },
  ],
  schedule: null,
  volume24h: 151_400,
  openInterest: 2_050,
};
const spec = perpPriceSpec(BTC);

describe('the perp header', () => {
  it('shows the marks, the index, funding, leverage and the schedule', () => {
    const h = perpHeader(BTC, { rate: '0.000125', nextFundingTimeMs: NOW + (3 * 3600 + 12 * 60) * 1000, markPrice: 5_964_300 }, spec, NOW, 'utc');
    expect(h).toEqual({
      title: '0.0001 BTC',
      ticker: 'KXBTCPERP',
      status: 'open',
      last: { underlying: '59,650.00', perContract: '$5.9650' },
      settlementMark: { underlying: '59,643.00', perContract: '$5.9643' },
      liquidationMark: { underlying: '59,645.00', perContract: '$5.9645' },
      index: { underlying: '59,639.00', perContract: '$5.9639' },
      fundingRate: '0.0125%',
      nextFunding: 'in 3h 12m',
      leverage: '6.27×',
      leverageByNotional: [
        { notional: '$1K', leverage: '6.27×' },
        { notional: '$1M', leverage: '6.11×' },
      ],
      schedule: 'trades around the clock',
      volume24h: '1,514',
      openInterest: '20.5',
    });
  });

  it('says when a scheduled market closes or opens', () => {
    const at = (schedule: PerpView['schedule']) => perpHeader({ ...BTC, schedule }, null, spec, NOW, 'utc').schedule;
    expect(at({ isOpen: true, nextCloseMs: NOW + 90 * 60_000, nextOpenMs: null })).toBe('open, closes in 1h 30m');
    expect(at({ isOpen: false, nextCloseMs: null, nextOpenMs: NOW + 2 * 3600_000 })).toBe('closed, opens in 2h');
    expect(at({ isOpen: false, nextCloseMs: null, nextOpenMs: Date.parse('2026-11-30T14:30:00Z') })).toMatch(/^closed until Mon, Nov 30, 2:30\sPM$/u);
    expect(at({ isOpen: false, nextCloseMs: null, nextOpenMs: null })).toBe('closed');
  });

  it('turns exact rate text into a percent, and shows a dash for what is absent', () => {
    expect(['0.000125', '-0.0003', '0', '-0', '1.5', '0.00001', 'abc', null].map(percentOf)).toEqual(['0.0125%', '−0.03%', '0%', '0%', '150%', '0.001%', '—', '—']);
    expect([leverageText('6.2745'), leverageText(null), leverageText('0')]).toEqual(['6.27×', '—', '—']);
    const none = perpHeader(null, null, null, NOW, 'utc');
    expect([none.title, none.status, none.settlementMark.underlying, none.fundingRate, none.nextFunding, none.schedule, none.volume24h]).toEqual(['', '—', '—', '—', '—', '—', '—']);
    expect(none.leverageByNotional).toEqual([]);
  });

  it('rounds the percent to 4 decimal places, half away from zero, in exact decimals with trailing zeros dropped', () => {
    // A rate with as many digits as the estimates carry (the header showed "0.01047951545675%" at the gate, 2026-11-27).
    expect(percentOf('0.0001047951545675')).toBe('0.0105%');
    expect(percentOf('-0.0001047951545675')).toBe('−0.0105%');
    // Halves go away from zero; below a half goes towards it, however long the digits (no float would hold these).
    expect(['0.0000005', '-0.0000005', '0.0000004999999999999', '0.00000149999999999999999', '0.0000015'].map(percentOf)).toEqual(['0.0001%', '−0.0001%', '0%', '0.0001%', '0.0002%']);
    // A carry through every place, and one into the whole percent.
    expect(['0.0000999995', '0.0099999951', '12.3456789'].map(percentOf)).toEqual(['0.01%', '1%', '1234.5679%']);
    // A negative rate that rounds to 0 is 0, with no sign.
    expect(percentOf('-0.000000004')).toBe('0%');
  });

  it('says the status in the search’s words, and notes no such perp or a failed read of the market', () => {
    expect((['inactive', 'finalized'] as const).map((status) => perpHeader({ ...BTC, status }, null, spec, NOW, 'utc').status)).toEqual(['paused', 'settled']);
    expect(perpMarketNote(undefined, false)).toEqual({ missing: false, note: null });
    expect(perpMarketNote({ market: null, funding: null }, true)).toEqual({ missing: true, note: 'no such perp' });
    expect(perpMarketNote(undefined, true)).toEqual({ missing: false, note: "couldn't read the perp" });
    expect(perpMarketNote({ market: BTC, funding: null }, true)).toEqual({ missing: false, note: "couldn't read the perp; showing the last read" });
  });
});
