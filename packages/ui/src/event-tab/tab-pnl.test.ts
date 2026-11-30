import { describe, expect, it } from 'vitest';
import type { AccountPosition } from '@improvedbroccoli/protocol';
import { pnlText, tabPnl, valuedMarkets } from './tab-pnl';

const A = 'KXTEST-26NOV23-A';
const B = 'KXTEST-26NOV23-B';
const market = (ticker: string, yesBid: number | null, yesAsk: number | null) => ({ ticker, yesBid, yesAsk });
const pos = (ticker: string, position: number, marketExposure: number | null): AccountPosition => ({ ticker, position, marketExposure });

describe('tabPnl', () => {
  it('marks a YES position at the YES bid, less its cost', () => {
    // 3 contracts held at a cost of $1.20; the YES bid is $0.50: worth $1.50, so +$0.30.
    expect(tabPnl([pos(A, 300, 1_200_000)], [market(A, 5000, 5200)])).toEqual({ yes: 3, no: 0, pnlMicro: 300_000, stale: false });
  });

  it('marks a NO position at the NO bid (1 minus the YES ask), less its cost', () => {
    // 2 NO contracts at a cost of $1.00; the YES ask is $0.60, so the NO bid is $0.40: worth $0.80, so -$0.20.
    expect(tabPnl([pos(A, -200, 1_000_000)], [market(A, 5800, 6000)])).toEqual({ yes: 0, no: 2, pnlMicro: -200_000, stale: false });
  });

  it('sums the YES and the NO holdings apart, and keeps a half contract', () => {
    const r = tabPnl([pos(A, 150, 600_000), pos(B, -100, 300_000)], [market(A, 5000, 5100), market(B, 6900, 7000)]);
    // A: 1.5 x $0.50 - $0.60 = +$0.15. B: 1 x $0.30 - $0.30 = $0.
    expect(r).toEqual({ yes: 1.5, no: 1, pnlMicro: 150_000, stale: false });
  });

  it('has no P&L when a held market has no bid on the side it would close on', () => {
    expect(tabPnl([pos(A, 100, 500_000)], [market(A, null, 5100)]).pnlMicro).toBeNull();
    expect(tabPnl([pos(A, 100, 500_000)], [market(A, 0, 5100)]).pnlMicro).toBeNull();
    expect(tabPnl([pos(A, -100, 500_000)], [market(A, 4900, null)]).pnlMicro).toBeNull();
    expect(tabPnl([pos(A, -100, 500_000)], [market(A, 4900, 10_000)]).pnlMicro).toBeNull();
    // The contracts still count.
    expect(tabPnl([pos(A, 100, 500_000), pos(B, 100, 100_000)], [market(A, null, 5100), market(B, 5000, 5100)])).toEqual({ yes: 2, no: 0, pnlMicro: null, stale: false });
  });

  it('has no P&L when a held position has no known cost', () => {
    expect(tabPnl([pos(A, 100, null)], [market(A, 5000, 5100)])).toEqual({ yes: 1, no: 0, pnlMicro: null, stale: false });
  });

  it('holds nothing: zero contracts and zero P&L, whether or not the markets have bids', () => {
    expect(tabPnl([], [market(A, null, null)])).toEqual({ yes: 0, no: 0, pnlMicro: 0, stale: false });
    expect(tabPnl([pos(A, 0, 0)], [market(A, null, null)])).toEqual({ yes: 0, no: 0, pnlMicro: 0, stale: false });
  });

  it("ignores a position in another event's market", () => {
    const r = tabPnl([pos('KXOTHER-26NOV23-Z', 500, 2_000_000), pos(A, 100, 400_000)], [market(A, 5000, 5100)]);
    expect(r).toEqual({ yes: 1, no: 0, pnlMicro: 100_000, stale: false });
  });
});

describe('valuedMarkets (Kenning\'s decision 59)', () => {
  it('values a position only while its market is active: a paused or closed one reads "—"', () => {
    const held: AccountPosition[] = [{ ticker: 'KXE-A', position: 300, marketExposure: 1_200_000 }];
    const market = (status: string) => ({ ticker: 'KXE-A', status, yesBid: 4700, yesAsk: 5100 });
    expect(tabPnl(held, valuedMarkets([market('active')])).pnlMicro).toBe(210_000);
    for (const status of ['inactive', 'closed', 'determined']) expect(tabPnl(held, valuedMarkets([market(status)])).pnlMicro).toBeNull();
  });
});

describe('pnlText', () => {
  it('signs the dollars, rounding a gain down and a loss up, and shows a dash for none', () => {
    expect(pnlText(259_999)).toBe('+$0.25');
    expect(pnlText(-250_001)).toBe('−$0.26');
    expect(pnlText(0)).toBe('+$0.00');
    expect(pnlText(null)).toBe('—');
  });
});
