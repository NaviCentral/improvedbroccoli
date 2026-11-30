/** The lots engine: FIFO lots from fills and settlements, the fee splits, the sides, the settlements and the problems. Synthetic data only. */
import { describe, expect, it } from 'vitest';
import type { PrivateFill } from '../live/private-messages';
import type { LotSettlement } from './lot-types';
import { buildLots } from './lots';

const T = 'KXTEST-26DEC31-A';

/** A fill: `side` is the direction it moved the position (yes: toward YES). Counts in 0.01 contracts, prices in $0.0001. */
function fill(tradeId: string, tsMs: number, side: 'yes' | 'no', yesPrice: number, count: number, fee: number, extra: Partial<PrivateFill> = {}): PrivateFill {
  return { tradeId, orderId: `o-${tradeId}`, ticker: T, isTaker: true, outcomeSide: side, yesPrice, count, fee, tsMs, ...extra };
}

function settlement(id: string, settledMs: number, yesPayout: number, extra: Partial<LotSettlement> = {}): LotSettlement {
  return { ticker: T, subaccount: null, settledMs, yesPayout, yesCount: null, noCount: null, id, ...extra };
}

describe('buildLots: first in first out', () => {
  it('buy 3 YES, sell 1, sell 2: prices in the lot own terms, each part its fees', () => {
    const r = buildLots([fill('a', 1, 'yes', 6000, 300, 30), fill('b', 2, 'no', 7000, 100, 10), fill('c', 3, 'no', 8000, 200, 21)], []);
    expect(r.problems).toEqual([]);
    expect(r.open).toEqual([]);
    expect(r.closed).toEqual([
      { subaccount: 0, ticker: T, side: 'yes', count: 100, openTradeId: 'a', openedMs: 1, entryPrice: 6000, openFee: 10, closedMs: 2, exitPrice: 7000, closeFee: 10, closedBy: 'fill', closeId: 'b' },
      { subaccount: 0, ticker: T, side: 'yes', count: 200, openTradeId: 'a', openedMs: 1, entryPrice: 6000, openFee: 20, closedMs: 3, exitPrice: 8000, closeFee: 21, closedBy: 'fill', closeId: 'c' },
    ]);
  });

  it('two buys then one sale across both: oldest lot first, the fee remainder to the first part, the lot fee split by its own rule', () => {
    const r = buildLots([fill('a', 1, 'yes', 5000, 100, 7), fill('b', 2, 'yes', 6000, 100, 5), fill('c', 3, 'no', 7000, 150, 11)], []);
    expect(r.closed).toEqual([
      { subaccount: 0, ticker: T, side: 'yes', count: 100, openTradeId: 'a', openedMs: 1, entryPrice: 5000, openFee: 7, closedMs: 3, exitPrice: 7000, closeFee: 8, closedBy: 'fill', closeId: 'c' },
      { subaccount: 0, ticker: T, side: 'yes', count: 50, openTradeId: 'b', openedMs: 2, entryPrice: 6000, openFee: 2, closedMs: 3, exitPrice: 7000, closeFee: 3, closedBy: 'fill', closeId: 'c' },
    ]);
    expect(r.open).toEqual([{ subaccount: 0, ticker: T, side: 'yes', count: 50, openTradeId: 'b', openedMs: 2, entryPrice: 6000, openFee: 3 }]);
  });

  it('three equal parts: the remainder goes to the first and the shares add back to the fee', () => {
    const r = buildLots([fill('a', 1, 'yes', 5000, 100, 0), fill('b', 2, 'yes', 5000, 100, 0), fill('c', 3, 'yes', 5000, 100, 0), fill('d', 4, 'no', 5000, 300, 10)], []);
    expect(r.closed.map((c) => c.closeFee)).toEqual([4, 3, 3]);
    expect(r.closed.reduce((a, c) => a + c.closeFee, 0)).toBe(10);
  });

  it('a lot sold in three pieces: the last carries what is left, so the open fee adds back exactly; fractional counts', () => {
    const r = buildLots([fill('a', 1, 'yes', 5000, 100, 10), fill('b', 2, 'no', 5000, 33, 5), fill('c', 3, 'no', 5000, 33, 5), fill('d', 4, 'no', 5000, 34, 5)], []);
    expect(r.closed.map((c) => [c.count, c.openFee, c.closeFee])).toEqual([
      [33, 3, 5],
      [33, 3, 5],
      [34, 4, 5],
    ]);
    expect(r.open).toEqual([]);
  });

  it('exact where a float is not: a lot fee of 685,819,134 closed 26,947,347 of 52,755,318, and a fill fee of 396,086,966 over two lots', () => {
    const a = buildLots([fill('a', 1, 'yes', 5000, 52_755_318, 685_819_134), fill('b', 2, 'no', 5000, 26_947_347, 0)], []);
    expect(a.closed[0]?.openFee).toBe(350_315_511);
    expect(a.open[0]?.openFee).toBe(685_819_134 - 350_315_511);
    // A small first part, so the second part's share is the exact floor with no remainder added.
    const b = buildLots([fill('a', 1, 'yes', 5000, 1_563_336, 0), fill('b', 2, 'yes', 5000, 52_448_523, 0), fill('c', 3, 'no', 5000, 54_011_859, 396_086_966)], []);
    expect(b.closed.map((c) => c.closeFee)).toEqual([11_464_464, 384_622_502]);
    expect(b.closed.reduce((s, c) => s + c.closeFee, 0)).toBe(396_086_966);
  });

  it('FIFO on the NO side: the oldest NO lot first, at the NO price', () => {
    const r = buildLots([fill('a', 1, 'no', 3000, 100, 4), fill('b', 2, 'no', 4000, 100, 6), fill('c', 3, 'yes', 2000, 150, 9)], []);
    expect(r.closed.map((c) => [c.openTradeId, c.side, c.count, c.entryPrice, c.exitPrice, c.openFee])).toEqual([
      ['a', 'no', 100, 7000, 8000, 4],
      ['b', 'no', 50, 6000, 8000, 3],
    ]);
    expect(r.open).toEqual([{ subaccount: 0, ticker: T, side: 'no', count: 50, openTradeId: 'b', openedMs: 2, entryPrice: 6000, openFee: 3 }]);
  });

  it('half a contract (0.5) and a fee of 1 are kept whole', () => {
    const r = buildLots([fill('a', 1, 'yes', 4000, 50, 1), fill('b', 2, 'no', 4500, 50, 1)], []);
    expect(r.closed).toHaveLength(1);
    expect(r.closed[0]).toMatchObject({ count: 50, entryPrice: 4000, exitPrice: 4500, openFee: 1, closeFee: 1 });
  });
});

describe('buildLots: the NO side and crossing zero', () => {
  it('buy NO at a YES price of 0.30 (entry 0.70), closed by a fill toward YES at the NO price', () => {
    const r = buildLots([fill('a', 1, 'no', 3000, 100, 4), fill('b', 2, 'yes', 2000, 100, 6)], []);
    expect(r.open).toEqual([]);
    expect(r.closed).toEqual([
      { subaccount: 0, ticker: T, side: 'no', count: 100, openTradeId: 'a', openedMs: 1, entryPrice: 7000, openFee: 4, closedMs: 2, exitPrice: 8000, closeFee: 6, closedBy: 'fill', closeId: 'b' },
    ]);
  });

  it('a fill that crosses zero closes the 2 YES and opens 3 NO, its fee split 2:3', () => {
    const r = buildLots([fill('a', 1, 'yes', 5000, 200, 3), fill('b', 2, 'no', 4000, 500, 11)], []);
    expect(r.closed).toEqual([
      { subaccount: 0, ticker: T, side: 'yes', count: 200, openTradeId: 'a', openedMs: 1, entryPrice: 5000, openFee: 3, closedMs: 2, exitPrice: 4000, closeFee: 5, closedBy: 'fill', closeId: 'b' },
    ]);
    expect(r.open).toEqual([{ subaccount: 0, ticker: T, side: 'no', count: 300, openTradeId: 'b', openedMs: 2, entryPrice: 6000, openFee: 6 }]);
  });

  it('a fill that closes nothing opens at the price in its side terms; a YES fill at 10000 and a NO lot at price 0 are legal', () => {
    const r = buildLots([fill('a', 1, 'yes', 10000, 100, 0), fill('b', 2, 'no', 10000, 100, 0)], []);
    expect(r.closed[0]).toMatchObject({ side: 'yes', entryPrice: 10000, exitPrice: 10000 });
    expect(r.problems).toEqual([]);
  });
});

describe('buildLots: settlements', () => {
  it('closes YES lots at 10000 and NO lots at 0, with no fee, and a matching count gives no problem', () => {
    const yes = buildLots([fill('a', 1, 'yes', 6000, 100, 4)], [settlement('s1', 100, 10000, { yesCount: 100, noCount: 0 })]);
    expect(yes.problems).toEqual([]);
    expect(yes.open).toEqual([]);
    expect(yes.closed).toEqual([
      { subaccount: 0, ticker: T, side: 'yes', count: 100, openTradeId: 'a', openedMs: 1, entryPrice: 6000, openFee: 4, closedMs: 100, exitPrice: 10000, closeFee: 0, closedBy: 'settlement', closeId: 's1' },
    ]);
    const no = buildLots([fill('a', 1, 'no', 3000, 200, 8)], [settlement('s1', 100, 10000, { yesCount: 0, noCount: 200 })]);
    expect(no.problems).toEqual([]);
    expect(no.closed[0]).toMatchObject({ side: 'no', count: 200, entryPrice: 7000, exitPrice: 0, closeFee: 0, closedBy: 'settlement' });
  });

  it('a scalar payout: YES at the value, NO at 10000 less it', () => {
    const yes = buildLots([fill('a', 1, 'yes', 6000, 100, 0)], [settlement('s1', 100, 2500)]);
    expect(yes.closed[0]?.exitPrice).toBe(2500);
    const no = buildLots([fill('a', 1, 'no', 6000, 100, 0)], [settlement('s1', 100, 2500)]);
    expect(no.closed[0]?.exitPrice).toBe(7500);
  });

  it('a count that differs is a problem and the lots still close; a record without counts checks nothing', () => {
    const r = buildLots([fill('a', 1, 'yes', 6000, 100, 0)], [settlement('s1', 100, 10000, { yesCount: 90, noCount: 0 })]);
    expect(r.problems).toEqual([{ kind: 'settlement-count', subaccount: 0, ticker: T, settlementId: 's1', lotsYes: 100, lotsNo: 0, kalshiYes: 90, kalshiNo: 0 }]);
    expect(r.closed).toHaveLength(1);
    expect(r.open).toEqual([]);
    const none = buildLots([fill('a', 1, 'yes', 6000, 100, 0)], [settlement('s1', 100, 10000)]);
    expect(none.problems).toEqual([]);
  });

  it('a record with counts but no fills at all is a count problem (history missing)', () => {
    const r = buildLots([], [settlement('s1', 100, 10000, { yesCount: 100, noCount: 0 })]);
    expect(r.problems).toEqual([{ kind: 'settlement-count', subaccount: 0, ticker: T, settlementId: 's1', lotsYes: 0, lotsNo: 0, kalshiYes: 100, kalshiNo: 0 }]);
  });

  it('counts only the fills before the settlement; one at or after it is applied after, and the lot it opens stays open with a problem', () => {
    const r = buildLots(
      [fill('a', 1, 'yes', 6000, 100, 0), fill('b', 100, 'yes', 6500, 40, 2), fill('c', 120, 'no', 7000, 10, 1)],
      [settlement('s1', 100, 10000, { yesCount: 100, noCount: 0 })],
    );
    expect(r.problems).toEqual([{ kind: 'open-after-settlement', subaccount: 0, ticker: T, settlementId: 's1' }]);
    expect(r.closed.map((c) => [c.closeId, c.count, c.closedBy])).toEqual([
      ['s1', 100, 'settlement'],
      ['c', 10, 'fill'],
    ]);
    expect(r.open).toEqual([{ subaccount: 0, ticker: T, side: 'yes', count: 30, openTradeId: 'b', openedMs: 100, entryPrice: 6500, openFee: 2 - Math.floor((2 * 10) / 40) }]);
  });

  it('two subaccounts in one market stay apart, each closed once by the one payout at its own record', () => {
    const r = buildLots(
      [fill('a', 1, 'yes', 6000, 100, 0), fill('b', 2, 'yes', 5000, 50, 0, { subaccount: 1 }), fill('c', 3, 'no', 5500, 20, 0, { subaccount: 1 })],
      [
        settlement('s0', 100, 10000, { subaccount: null, yesCount: 100, noCount: 0 }),
        settlement('s1', 101, 10000, { subaccount: 1, yesCount: 30, noCount: 0 }),
      ],
    );
    expect(r.problems).toEqual([]);
    expect(r.open).toEqual([]);
    const settled = r.closed.filter((c) => c.closedBy === 'settlement');
    expect(settled.map((c) => [c.subaccount, c.count, c.closeId, c.closedMs])).toEqual([
      [0, 100, 's0', 100],
      [1, 30, 's1', 101],
    ]);
    expect(r.closed.filter((c) => c.closedBy === 'fill')).toHaveLength(1);
    expect(r.closed.find((c) => c.closedBy === 'fill')).toMatchObject({ subaccount: 1, count: 20 });
  });

  it('a subaccount without its own record closes at the market record, with no count check', () => {
    const r = buildLots([fill('a', 1, 'yes', 6000, 100, 0, { subaccount: 2 })], [settlement('s0', 100, 0)]);
    expect(r.problems).toEqual([]);
    expect(r.closed[0]).toMatchObject({ subaccount: 2, exitPrice: 0, closeId: 's0' });
  });

  it('a subaccount without its own record closes at the earliest of several records', () => {
    const r = buildLots(
      [fill('a', 1, 'yes', 6000, 100, 0, { subaccount: 2 })],
      [settlement('late', 300, 10000, { subaccount: 1 }), settlement('early', 100, 10000, { subaccount: 0 }), settlement('mid', 200, 10000, { subaccount: 3 })],
    );
    expect(r.problems).toEqual([]);
    expect(r.closed.filter((c) => c.subaccount === 2).map((c) => [c.closeId, c.closedMs])).toEqual([['early', 100]]);
  });

  it('a later record with a different payout, or different counts for the same subaccount, is a settlement-differs problem; the lots still close', () => {
    const payout = buildLots(
      [fill('a', 1, 'yes', 6000, 100, 0), fill('b', 2, 'yes', 6000, 100, 0, { subaccount: 1 })],
      [settlement('s0', 100, 10000, { subaccount: 0 }), settlement('s1', 200, 0, { subaccount: 1 })],
    );
    expect(payout.problems).toEqual([{ kind: 'settlement-differs', subaccount: 1, ticker: T, settlementId: 's1' }]);
    expect(payout.closed.map((c) => [c.subaccount, c.exitPrice])).toEqual([
      [0, 10000],
      [1, 0],
    ]);
    const counts = buildLots([fill('a', 1, 'yes', 6000, 100, 0)], [settlement('s0', 100, 10000, { yesCount: 100, noCount: 0 }), settlement('s0b', 200, 10000, { yesCount: 90, noCount: 0 })]);
    expect(counts.problems).toEqual([{ kind: 'settlement-differs', subaccount: 0, ticker: T, settlementId: 's0b' }]);
    expect(counts.closed).toHaveLength(1);
    // An identical second record is no problem.
    const same = buildLots([fill('a', 1, 'yes', 6000, 100, 0)], [settlement('s0', 100, 10000, { yesCount: 100, noCount: 0 }), settlement('s0b', 200, 10000, { yesCount: 100, noCount: 0 })]);
    expect(same.problems).toEqual([]);
  });

  it('a count mismatch on NO alone (YES matching) is a problem', () => {
    const r = buildLots([fill('a', 1, 'no', 3000, 100, 0)], [settlement('s1', 100, 0, { yesCount: 0, noCount: 90 })]);
    expect(r.problems).toEqual([{ kind: 'settlement-count', subaccount: 0, ticker: T, settlementId: 's1', lotsYes: 0, lotsNo: 100, kalshiYes: 0, kalshiNo: 90 }]);
    expect(r.closed).toHaveLength(1);
  });

  it('a lot closed in part and then settled: the open fee that is left goes to the settlement row', () => {
    const r = buildLots([fill('a', 1, 'yes', 6000, 100, 10), fill('b', 2, 'no', 7000, 40, 3)], [settlement('s1', 100, 10000)]);
    expect(r.closed.map((c) => [c.closedBy, c.count, c.openFee, c.closeFee])).toEqual([
      ['fill', 40, 4, 3],
      ['settlement', 60, 6, 0],
    ]);
    expect(r.open).toEqual([]);
  });

  it('open-after-settlement is raised once for two fills that open after the record', () => {
    const r = buildLots(
      [fill('a', 1, 'yes', 6000, 100, 0), fill('b', 100, 'yes', 6500, 10, 0), fill('c', 101, 'yes', 6500, 10, 0)],
      [settlement('s1', 100, 10000, { yesCount: 100, noCount: 0 })],
    );
    expect(r.problems).toEqual([{ kind: 'open-after-settlement', subaccount: 0, ticker: T, settlementId: 's1' }]);
    expect(r.open.map((o) => o.openTradeId)).toEqual(['b', 'c']);
  });

  it('an unreadable settlement is ignored with a problem (a bad payout, no id, a bad time, no ticker)', () => {
    const r = buildLots(
      [fill('a', 1, 'yes', 6000, 100, 0)],
      [settlement('p', 100, 10001), settlement('', 100, 10000), settlement('t', Number.NaN, 10000), { ...settlement('n', 100, 10000), ticker: '' }],
    );
    expect(r.problems).toEqual([
      { kind: 'unreadable-settlement', ticker: T, settlementId: 'p' },
      { kind: 'unreadable-settlement', ticker: T, settlementId: null },
      { kind: 'unreadable-settlement', ticker: T, settlementId: 't' },
      { kind: 'unreadable-settlement', ticker: null, settlementId: 'n' },
    ]);
    expect(r.closed).toEqual([]);
    expect(r.open).toHaveLength(1);
  });

  it('a settlement whose count is unreadable still closes the lots at its payout, with the problem and no count check (the owner, 2026-11-25)', () => {
    for (const counts of [{ yesCount: 1.5, noCount: 0 }, { yesCount: 100, noCount: -1 }, { yesCount: Number.NaN as never }]) {
      const r = buildLots([fill('a', 1, 'yes', 6000, 100, 0)], [settlement('c', 100, 10000, counts)]);
      expect(r.problems).toEqual([{ kind: 'unreadable-settlement', ticker: T, settlementId: 'c' }]);
      expect(r.closed).toMatchObject([{ exitPrice: 10000, closedBy: 'settlement', closeId: 'c', count: 100 }]);
      expect(r.open).toEqual([]);
    }
  });
});

describe('buildLots: a settlement with no counts beside one with counts', () => {
  it('a record without counts does not hide an earlier real count difference, and is not compared', () => {
    const real = (id: string, ms: number, yes: number): LotSettlement => settlement(id, ms, 10_000, { subaccount: 0, yesCount: yes, noCount: 0 });
    const r = buildLots([], [real('r1', 10, 100), settlement('m', 20, 10_000), real('r2', 30, 200)]);
    expect(r.problems.filter((p) => p.kind === 'settlement-differs')).toEqual([{ kind: 'settlement-differs', subaccount: 0, ticker: T, settlementId: 'r2' }]);
  });
});

describe('buildLots: unreadable fills, order and size', () => {
  it('leaves out each unreadable fill with a problem and keeps the readable one', () => {
    const bad: PrivateFill[] = [
      fill('b1', 1, 'yes', 5000, 0, 0),
      fill('b2', 1, 'yes', 5000, 1.5, 0),
      fill('b3', 1, 'yes', 10001, 100, 0),
      fill('b4', 1, 'yes', 5000.5, 100, 0),
      fill('b5', 1, 'yes', 5000, 100, -1),
      fill('b6', 1, 'yes', 5000, 100, 0, { ticker: '' }),
      fill('', 1, 'yes', 5000, 100, 0),
    ];
    const r = buildLots([...bad, fill('ok', 2, 'yes', 5000, 100, 0)], []);
    expect(r.problems.map((p) => p.kind)).toEqual(Array(7).fill('unreadable-fill'));
    expect(r.problems[0]).toEqual({ kind: 'unreadable-fill', subaccount: 0, ticker: T, tradeId: 'b1' });
    expect(r.open).toHaveLength(1);
    expect(r.moves.map((m) => m.tradeId)).toEqual(['ok']);
  });

  it('ties in time keep the caller order, not the trade ID order (moves too)', () => {
    // Given b then a: b (toward YES, opens YES 100) runs first, then a (toward NO) closes it; by ID it would be the other way round.
    const r = buildLots([fill('b', 5, 'yes', 4000, 100, 0), fill('a', 5, 'no', 4000, 100, 0)], []);
    expect(r.open).toEqual([]);
    expect(r.closed).toHaveLength(1);
    expect(r.closed[0]).toMatchObject({ side: 'yes', openTradeId: 'b', closeId: 'a' });
    expect(r.moves.map((m) => m.tradeId)).toEqual(['b', 'a']);
  });

  it('a tie whose fills all carry postPosition is ordered so the positions chain (moves too); a chain already in order stays', () => {
    // Given c (toward NO, position after 0) then d (toward YES, position after 100): d's position before is 0, so d goes first.
    const r = buildLots([fill('c', 5, 'no', 4000, 100, 0, { postPosition: 0 }), fill('d', 5, 'yes', 4000, 100, 0, { postPosition: 100 })], []);
    expect(r.closed).toHaveLength(1);
    expect(r.closed[0]).toMatchObject({ side: 'yes', openTradeId: 'd', closeId: 'c' });
    expect(r.moves.map((m) => m.tradeId)).toEqual(['d', 'c']);
    const same = buildLots([fill('d', 5, 'yes', 4000, 100, 0, { postPosition: 100 }), fill('c', 5, 'no', 4000, 100, 0, { postPosition: 0 })], []);
    expect(same.moves.map((m) => m.tradeId)).toEqual(['d', 'c']);
    // One fill without postPosition: the caller's order.
    const mixed = buildLots([fill('c', 5, 'no', 4000, 100, 0, { postPosition: 0 }), fill('d', 5, 'yes', 4000, 100, 0)], []);
    expect(mixed.moves.map((m) => m.tradeId)).toEqual(['c', 'd']);
  });

  it('a fill with subaccount undefined counts as 0 and meets the lots of subaccount 0', () => {
    const r = buildLots([fill('a', 1, 'yes', 5000, 100, 0, { subaccount: undefined }), fill('b', 2, 'no', 5000, 100, 0, { subaccount: 0 })], []);
    expect(r.open).toEqual([]);
    expect(r.closed).toHaveLength(1);
    expect(r.closed[0]).toMatchObject({ subaccount: 0, openTradeId: 'a', closeId: 'b' });
  });

  it('leaves out a bad side, a non-finite time and a bad subaccount or price, each with its problem', () => {
    const bad: PrivateFill[] = [
      fill('s1', 1, 'up' as never, 5000, 100, 0),
      fill('t1', Number.NaN, 'yes', 5000, 100, 0),
      fill('t2', Number.POSITIVE_INFINITY, 'yes', 5000, 100, 0),
      fill('u1', 1, 'yes', 5000, 100, 0, { subaccount: -1 }),
      fill('u2', 1, 'yes', 5000, 100, 0, { subaccount: 1.5 }),
      fill('p1', 1, 'yes', -1, 100, 0),
    ];
    const r = buildLots([...bad, fill('ok', 2, 'yes', 5000, 100, 0)], []);
    expect(r.problems).toEqual(['s1', 't1', 't2', 'u1', 'u2', 'p1'].map((tradeId) => ({ kind: 'unreadable-fill', subaccount: 0, ticker: T, tradeId })));
    expect(r.open).toHaveLength(1);
    expect(r.moves.map((m) => m.tradeId)).toEqual(['ok']);
  });

  it('a second fill with the same trade ID in a subaccount and market is skipped with a problem; another subaccount or market is not a duplicate', () => {
    const r = buildLots(
      [fill('a', 1, 'yes', 5000, 100, 0), fill('a', 2, 'yes', 5000, 100, 0), fill('a', 3, 'yes', 5000, 100, 0, { subaccount: 1 }), fill('a', 4, 'yes', 5000, 100, 0, { ticker: 'KXOTHER' })],
      [],
    );
    expect(r.problems).toEqual([{ kind: 'duplicate-fill', subaccount: 0, ticker: T, tradeId: 'a' }]);
    expect(r.open.map((o) => [o.subaccount, o.ticker, o.count])).toEqual([
      [0, T, 100],
      [1, T, 100],
      [0, 'KXOTHER', 100],
    ]);
    expect(r.moves).toHaveLength(3);
  });

  it('100,000 lots and more: no throw, exact results', () => {
    const n = 120_000;
    const buys: PrivateFill[] = [];
    for (let i = 0; i < n; i++) buys.push(fill(`b${i}`, i + 1, 'yes', 5000, 1, 1));
    const held = buildLots(buys, []);
    expect(held.open).toHaveLength(n);
    const sold = buildLots([...buys, fill('s', n + 1, 'no', 6000, n - 1, 0)], []);
    expect(sold.closed).toHaveLength(n - 1);
    expect(sold.open).toHaveLength(1);
    expect(sold.open[0]?.openTradeId).toBe(`b${n - 1}`);
  });

  it('a million contracts at 0.9999 and a large fee are exact', () => {
    const fee = 9_999_999_999;
    const r = buildLots([fill('a', 1, 'yes', 9999, 100_000_000, fee), fill('b', 2, 'no', 10000, 50_000_000, 7)], []);
    expect(r.closed).toEqual([
      { subaccount: 0, ticker: T, side: 'yes', count: 50_000_000, openTradeId: 'a', openedMs: 1, entryPrice: 9999, openFee: 4_999_999_999, closedMs: 2, exitPrice: 10000, closeFee: 7, closedBy: 'fill', closeId: 'b' },
    ]);
    expect(r.open).toEqual([{ subaccount: 0, ticker: T, side: 'yes', count: 50_000_000, openTradeId: 'a', openedMs: 1, entryPrice: 9999, openFee: 5_000_000_000 }]);
  });

  it('closed is oldest close first; open is oldest first', () => {
    const r = buildLots(
      [fill('a', 1, 'yes', 5000, 100, 0, { ticker: 'KXB' }), fill('b', 2, 'yes', 5000, 100, 0), fill('c', 3, 'no', 5000, 100, 0), fill('d', 4, 'no', 5000, 100, 0, { ticker: 'KXB' }), fill('e', 5, 'yes', 5000, 10, 0)],
      [],
    );
    expect(r.closed.map((c) => c.closeId)).toEqual(['c', 'd']);
    expect(r.open.map((o) => o.openTradeId)).toEqual(['e']);
  });
});

describe('buildLots: moves', () => {
  it('one per fill read: a buy, a sale and a crossing', () => {
    const r = buildLots([fill('a', 1, 'yes', 5000, 200, 0), fill('b', 2, 'no', 5000, 50, 0), fill('c', 3, 'no', 5000, 400, 0)], []);
    expect(r.moves).toEqual([
      { tradeId: 'a', closedSide: null, closed: 0, openedSide: 'yes', opened: 200 },
      { tradeId: 'b', closedSide: 'yes', closed: 50, openedSide: null, opened: 0 },
      { tradeId: 'c', closedSide: 'yes', closed: 150, openedSide: 'no', opened: 250 },
    ]);
  });
});
