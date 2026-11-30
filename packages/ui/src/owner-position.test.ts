import { describe, expect, it } from 'vitest';
import { ownerPositionCells, pnlIfWins, positionsByTicker } from './owner-position';

const held = (position: number, marketExposure: number | null) => positionsByTicker([{ ticker: 'KX-A', position, marketExposure }]);

describe('the owner position columns', () => {
  it('YES held: the contracts pay a dollar each if the market wins, less the cost', () => {
    // 3 contracts (300 units) that cost $1.20: pays $3.00, so +$1.80
    expect(pnlIfWins({ position: 300, marketExposure: 1_200_000 })).toBe(1_800_000);
    expect(ownerPositionCells(held(300, 1_200_000), 'KX-A')).toMatchObject({ position: 'YES 3', ifWins: '+$1.80', tone: 'up' });
  });

  it('NO held: it pays nothing if the market wins, so the P&L is the cost lost', () => {
    expect(ownerPositionCells(held(-250, 1_000_000), 'KX-A')).toMatchObject({ position: 'NO 2.5', ifWins: '−$1.00', tone: 'down' });
  });

  it('nothing held, or the view not read: the dash', () => {
    expect(ownerPositionCells(held(300, 1_200_000), 'KX-B')).toMatchObject({ position: '–', ifWins: '–', tone: 'flat' });
    expect(ownerPositionCells(null, 'KX-A')).toMatchObject({ position: '–', ifWins: '–' });
  });

  it('a held position with no known cost shows the position but no P&L', () => {
    expect(ownerPositionCells(held(100, null), 'KX-A')).toMatchObject({ position: 'YES 1', ifWins: '–' });
  });
});
