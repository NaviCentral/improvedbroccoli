import { describe, expect, it } from 'vitest';
import type { ExportRecord } from './ledger-export';
import { form8949Rows, lotSettlements, yearSummary, type Form8949Row } from './form-8949';
import type { ClosedLot } from './lot-types';
import { buildLots } from './lots';
import type { PrivateFill } from '../live/private-messages';

const utc = (s: string): number => Date.parse(s);
/** The rows of a year (2026 unless given), for the tests that don't look at `leftOut`. */
const rows = (closed: ClosedLot[], year = 2026): Form8949Row[] => form8949Rows(closed, year).rows;

function lot(over: Partial<ClosedLot> = {}): ClosedLot {
  return {
    subaccount: 0,
    ticker: 'KXTEST-26NOV25-B1',
    side: 'yes',
    count: 300,
    openTradeId: 't-open',
    openedMs: utc('2026-03-10T15:00:00Z'),
    entryPrice: 4000,
    openFee: 21_000,
    closedMs: utc('2026-06-10T15:00:00Z'),
    exitPrice: 6000,
    closeFee: 25_000,
    closedBy: 'fill',
    closeId: 't-close',
    ...over,
  };
}

describe('form8949Rows', () => {
  it('a YES lot sold at a gain: proceeds less the close fee, cost plus the open fee, exact', () => {
    const [row] = rows([lot()], 2026);
    expect(row).toMatchObject({
      description: '3 KXTEST-26NOV25-B1 YES',
      acquired: '2026-03-10',
      sold: '2026-06-10',
      proceeds: 1_775_000,
      cost: 1_221_000,
      gain: 554_000,
      box: 'C',
      subaccount: 0,
      side: 'yes',
      count: 300,
      closedBy: 'fill',
      openTradeId: 't-open',
      closeId: 't-close',
    });
  });

  it('a NO lot sold at a loss, in its own side terms, with fees in each', () => {
    const [row] = rows([lot({ side: 'no', count: 200, entryPrice: 5500, exitPrice: 3000, openFee: 10_000, closeFee: 0 })], 2026);
    expect(row).toMatchObject({ description: '2 KXTEST-26NOV25-B1 NO', proceeds: 600_000, cost: 1_110_000, gain: -510_000 });
  });

  it('a settlement close: count times the payout, no close fee', () => {
    const [row] = rows([lot({ count: 150, entryPrice: 3000, openFee: 5000, exitPrice: 10_000, closeFee: 0, closedBy: 'settlement', closeId: 'rec-1' })], 2026);
    expect(row).toMatchObject({ description: '1.5 KXTEST-26NOV25-B1 YES', proceeds: 1_500_000, cost: 455_000, gain: 1_045_000, closedBy: 'settlement', closeId: 'rec-1' });
  });

  it('a lot lost at settlement has no proceeds', () => {
    const [row] = rows([lot({ exitPrice: 0, closeFee: 0, closedBy: 'settlement' })], 2026);
    expect(row).toMatchObject({ proceeds: 0, cost: 1_221_000, gain: -1_221_000 });
  });

  it('puts a lot in the year of its sold date in US Eastern, to the millisecond at the new year', () => {
    const last = lot({ closedMs: utc('2027-01-01T04:59:59.999Z'), openTradeId: 'last' }); // 2026-12-31 23:59:59.999 EST
    const first = lot({ closedMs: utc('2027-01-01T05:00:00.000Z'), openTradeId: 'first' }); // 2027-01-01 00:00:00.000 EST
    expect(rows([last, first], 2026).map((r) => [r.openTradeId, r.sold])).toEqual([['last', '2026-12-31']]);
    expect(rows([last, first], 2027).map((r) => [r.openTradeId, r.sold])).toEqual([['first', '2027-01-01']]);
    expect(form8949Rows([last, first], 2026).leftOut).toEqual([]);
  });

  it('dates the acquisition in Eastern too: daylight time in summer, standard time in winter', () => {
    // 04:30Z is 00:30 on 1 July in EDT (UTC-4); a fixed UTC-5 would say 30 June
    const [summer] = rows([lot({ openedMs: utc('2026-07-01T04:30:00Z'), closedMs: utc('2026-07-02T04:30:00Z') })]);
    expect(summer).toMatchObject({ acquired: '2026-07-01', sold: '2026-07-02' });
    // in winter (EST, UTC-5) 04:30Z is 23:30 the evening before
    const [winter] = rows([lot({ openedMs: utc('2026-01-01T04:30:00Z'), closedMs: utc('2026-01-02T04:30:00Z') })]);
    expect(winter).toMatchObject({ acquired: '2025-12-31', sold: '2026-01-01' });
  });

  it('box F for a lot held over a year, C for one sold on the anniversary', () => {
    const opened = utc('2025-06-10T15:00:00Z');
    const got = form8949Rows(
      [
        lot({ openedMs: opened, closedMs: utc('2026-06-10T15:00:00Z'), openTradeId: 'on' }),
        lot({ openedMs: opened, closedMs: utc('2026-06-11T15:00:00Z'), openTradeId: 'after' }),
        lot({ openedMs: opened, closedMs: utc('2026-06-09T15:00:00Z'), openTradeId: 'before' }),
      ],
      2026,
    );
    expect(Object.fromEntries(got.rows.map((r) => [r.openTradeId, r.box]))).toEqual({ before: 'C', on: 'C', after: 'F' });
  });

  it('treats 29 February as 28 February in a year without one', () => {
    const opened = utc('2024-02-29T15:00:00Z');
    const got = form8949Rows(
      [lot({ openedMs: opened, closedMs: utc('2025-02-28T15:00:00Z'), openTradeId: 'a' }), lot({ openedMs: opened, closedMs: utc('2025-03-01T15:00:00Z'), openTradeId: 'b' })],
      2025,
    );
    expect(got.rows.map((r) => [r.openTradeId, r.box])).toEqual([['a', 'C'], ['b', 'F']]);
  });

  it('orders by date sold, then date acquired, then market, side and open trade', () => {
    const got = form8949Rows(
      [
        lot({ openTradeId: '1', closedMs: utc('2026-06-12T15:00:00Z'), openedMs: utc('2026-01-01T15:00:00Z') }),
        lot({ openTradeId: '2', closedMs: utc('2026-06-10T15:00:00Z'), openedMs: utc('2026-02-01T15:00:00Z') }),
        lot({ openTradeId: '3', closedMs: utc('2026-06-10T15:00:00Z'), openedMs: utc('2026-01-05T15:00:00Z') }),
        lot({ openTradeId: '5', closedMs: utc('2026-06-10T15:00:00Z'), openedMs: utc('2026-01-05T18:00:00Z'), side: 'no' }),
        lot({ openTradeId: '4', closedMs: utc('2026-06-10T15:00:00Z'), openedMs: utc('2026-01-05T16:00:00Z'), ticker: 'AAA' }),
        lot({ openTradeId: '6', closedMs: utc('2026-06-10T15:00:00Z'), openedMs: utc('2026-01-05T19:00:00Z'), side: 'no' }),
      ],
      2026,
    );
    expect(got.rows.map((r) => r.openTradeId)).toEqual(['4', '5', '6', '3', '2', '1']);
  });

  it('writes fractional counts as exact decimal text', () => {
    const d = (count: number): string | undefined => rows([lot({ count })])[0]?.description;
    expect(d(250)).toBe('2.5 KXTEST-26NOV25-B1 YES');
    expect(d(5)).toBe('0.05 KXTEST-26NOV25-B1 YES');
    expect(d(1234)).toBe('12.34 KXTEST-26NOV25-B1 YES');
    expect(d(100)).toBe('1 KXTEST-26NOV25-B1 YES');
  });

  it('stays exact for a large lot and leaves out one whose product passes a safe integer', () => {
    // 1,000,000 contracts at $0.9999
    const [big] = rows([lot({ count: 100_000_000, entryPrice: 9999, exitPrice: 10_000, openFee: 0, closeFee: 0 })], 2026);
    expect(big).toMatchObject({ proceeds: 1_000_000_000_000, cost: 999_900_000_000, gain: 100_000_000 });
    const huge = lot({ count: Number.MAX_SAFE_INTEGER, exitPrice: 10_000 });
    expect(form8949Rows([huge], 2026)).toEqual({ rows: [], leftOut: [{ lot: huge, reason: 'a product or the gain is past a safe integer' }] });
  });

  it('reports every lot it leaves out, with a plain reason, and never throws', () => {
    const badClosed = lot({ closedMs: Number.NaN, openTradeId: 'badclosed' });
    const badOpened = lot({ openedMs: -1, openTradeId: 'badopened' });
    const zero = lot({ count: 0, openTradeId: 'zero' });
    const fractionalPrice = lot({ entryPrice: 1.5, openTradeId: 'fracprice' });
    const negativeCount = lot({ count: -100, openTradeId: 'negcount' });
    const fractionalCount = lot({ count: 2.5, openTradeId: 'fraccount' });
    const negativeFee = lot({ closeFee: -1, openTradeId: 'negfee' });
    const nanPrice = lot({ exitPrice: Number.NaN, openTradeId: 'nanprice' });
    const huge = lot({ count: Number.MAX_SAFE_INTEGER, exitPrice: 10_000, openTradeId: 'huge' });
    const hugeGain = lot({ count: 1_000_000_000_000, entryPrice: 0, exitPrice: 10_000, openFee: 0, closeFee: 0, openTradeId: 'hugegain' });
    const good = lot({ openTradeId: 'good' });
    const other = lot({ closedMs: utc('2027-06-10T15:00:00Z'), openTradeId: 'otheryear', count: 0 }); // not in 2026: not this call's business
    const all = [badClosed, badOpened, zero, fractionalPrice, negativeCount, fractionalCount, negativeFee, nanPrice, huge, hugeGain, good, other];
    const got = form8949Rows(all, 2026);
    expect(got.rows.map((r) => r.openTradeId)).toEqual(['good']);
    expect(got.leftOut.map((x) => [x.lot.openTradeId, x.reason])).toEqual([
      ['badclosed', 'sold time unreadable, so it belongs to no year'],
      ['badopened', 'acquired time unreadable'],
      ['zero', 'count is zero'],
      ['fracprice', 'entry price is negative or not a whole number'],
      ['negcount', 'count is negative or not a whole number'],
      ['fraccount', 'count is negative or not a whole number'],
      ['negfee', 'close fee is negative or not a whole number'],
      ['nanprice', 'exit price is negative or not a whole number'],
      ['huge', 'a product or the gain is past a safe integer'],
      ['hugegain', 'a product or the gain is past a safe integer'],
    ]);
    expect(got.leftOut[0]?.lot).toBe(badClosed);
    // the other year: its own bad lot is reported there, and the lot with no readable sold date is reported in every year
    const next = form8949Rows(all, 2027);
    expect(next.rows).toEqual([]);
    expect(next.leftOut.map((x) => x.lot.openTradeId)).toEqual(['badclosed', 'otheryear']);
    expect(form8949Rows(all, 1999).leftOut.map((x) => x.lot.openTradeId)).toEqual(['badclosed']);
  });
});

describe('yearSummary', () => {
  it('totals the rows, the fees and the split by box', () => {
    const got = form8949Rows(
      [
        lot(), // short: proceeds 1,775,000, cost 1,221,000, gain 554,000, fees 46,000
        lot({ side: 'no', count: 200, entryPrice: 5500, exitPrice: 3000, openFee: 10_000, closeFee: 0, openTradeId: 'n' }), // short: 600,000 / 1,110,000 / -510,000, fees 10,000
        lot({ openedMs: utc('2025-01-05T15:00:00Z'), count: 100, entryPrice: 2000, exitPrice: 10_000, openFee: 3000, closeFee: 0, closedBy: 'settlement', openTradeId: 'l' }), // long: 1,000,000 / 203,000 / 797,000, fees 3,000
      ],
      2026,
    );
    expect(got.leftOut).toEqual([]);
    const s = yearSummary(got.rows);
    expect(s.rows).toBe(3);
    expect(s.proceeds).toBe(1_775_000 + 600_000 + 1_000_000);
    expect(s.cost).toBe(1_221_000 + 1_110_000 + 203_000);
    expect(s.gain).toBe(554_000 - 510_000 + 797_000);
    expect(s.fees).toBe(46_000 + 10_000 + 3000);
    expect(s.gainWithoutFees).toBe(900_000); // 841,000 + 59,000
    expect(s.byBox.C).toEqual({ rows: 2, proceeds: 2_375_000, cost: 2_331_000, gain: 44_000 });
    expect(s.byBox.F).toEqual({ rows: 1, proceeds: 1_000_000, cost: 203_000, gain: 797_000 });
    expect(s.byBox.C.gain + s.byBox.F.gain).toBe(s.gain);
  });

  it('is all zeros for no rows', () => {
    expect(yearSummary([])).toEqual({
      rows: 0,
      proceeds: 0,
      cost: 0,
      gain: 0,
      gainWithoutFees: 0,
      fees: 0,
      byBox: { C: { rows: 0, proceeds: 0, cost: 0, gain: 0 }, F: { rows: 0, proceeds: 0, cost: 0, gain: 0 } },
    });
  });
});

function rec(json: unknown, over: Partial<ExportRecord> = {}): ExportRecord {
  return { kind: 'settlement', key: 'k1', tsMs: utc('2026-11-26T01:00:00Z'), subaccount: 2, json: typeof json === 'string' ? json : JSON.stringify(json), ...over };
}

describe('lotSettlements', () => {
  const mr = (json: unknown, over: Partial<ExportRecord> = {}): ExportRecord =>
    rec(json, { kind: 'market-result', key: 'KXA-1', subaccount: null, tsMs: utc('2026-03-01T12:00:00Z'), ...over });

  it('reads market-result records: yes 10000, no 0, a scalar value, with no subaccount or counts and the id prefixed', () => {
    const base = { status: 'finalized', settled_ms: 1 };
    const out = lotSettlements([
      mr({ ticker: 'KXA-1', ...base, result: 'yes', yes_payout: 10_000 }),
      mr({ ticker: 'KXB-1', ...base, result: 'no', yes_payout: 0 }, { key: 'KXB-1' }),
      mr({ ticker: 'KXS-1', ...base, result: 'scalar', yes_payout: 3700 }, { key: 'KXS-1' }),
    ]);
    expect(out.skipped).toEqual([]);
    const t = utc('2026-03-01T12:00:00Z');
    expect(out.settlements).toEqual([
      { ticker: 'KXA-1', subaccount: null, settledMs: t, yesPayout: 10_000, yesCount: null, noCount: null, id: 'market-result|KXA-1' },
      { ticker: 'KXB-1', subaccount: null, settledMs: t, yesPayout: 0, yesCount: null, noCount: null, id: 'market-result|KXB-1' },
      { ticker: 'KXS-1', subaccount: null, settledMs: t, yesPayout: 3700, yesCount: null, noCount: null, id: 'market-result|KXS-1' },
    ]);
  });

  it("takes a market result's time from settled_ms when the record has none, and returns it beside a settlement record of the same market", () => {
    const out = lotSettlements([
      mr({ ticker: 'KXA-1', yes_payout: 10_000, settled_ms: 5000 }, { tsMs: null }),
      rec({ ticker: 'KXA-1', market_result: 'yes' }),
    ]);
    expect(out.settlements.map((s) => [s.id, s.settledMs, s.subaccount])).toEqual([
      ['market-result|KXA-1', 5000, null],
      ['k1', utc('2026-11-26T01:00:00Z'), 2],
    ]);
  });

  it("warns of a market result dated from the market's close, and not of one with a settlement time", () => {
    const out = lotSettlements([
      mr({ ticker: 'KXA-1', yes_payout: 0, settled_ms: 5, settled_ms_from: 'close' }),
      mr({ ticker: 'KXB-1', yes_payout: 0, settled_ms: 5, settled_ms_from: 'settlement' }, { key: 'KXB-1' }),
    ]);
    expect(out.settlements).toHaveLength(2);
    expect(out.warnings).toEqual(["KXA-1: dated from the market's close; Kalshi gave no settlement time"]);
  });

  describe('a market result beside a real settlement of the same market, through buildLots', () => {
    const t = (n: number): number => 1_700_000_000_000 + n;
    const fillA: PrivateFill = { tradeId: 'f1', orderId: 'o1', ticker: 'KXA-1', isTaker: true, outcomeSide: 'yes', yesPrice: 4000, count: 300, fee: 0, tsMs: t(0), subaccount: 0 };
    const real = (yesCount: string): ExportRecord =>
      rec({ ticker: 'KXA-1', market_result: 'yes', yes_count_fp: yesCount, no_count_fp: '0.00' }, { key: 's0', subaccount: 0, tsMs: t(1000) });
    const result = (payout: number, at = 2000): ExportRecord => mr({ ticker: 'KXA-1', yes_payout: payout, settled_ms: t(at) }, { tsMs: t(at) });
    const lots = (records: ExportRecord[]) => buildLots([fillA], lotSettlements(records).settlements);

    it('closes once, at the earliest record, with no problem when the payouts agree', () => {
      const r = lots([result(10_000), real('3.00')]);
      expect(r.problems).toEqual([]);
      expect(r.closed.map((c) => [c.closedMs, c.exitPrice, c.closeId])).toEqual([[t(1000), 10_000, 's0']]);
    });

    it('gives settlement-differs when the payouts differ', () => {
      const r = lots([real('3.00'), result(0)]);
      expect(r.problems).toEqual([{ kind: 'settlement-differs', subaccount: 0, ticker: 'KXA-1', settlementId: 'market-result|KXA-1' }]);
      expect(r.closed).toHaveLength(1);
      expect(r.closed[0]?.closeId).toBe('s0');
    });

    it("runs the count check against the real record, not the market result's empty counts, even when the result is earlier", () => {
      const r = lots([result(10_000, 500), real('5.00')]);
      expect(r.problems).toEqual([{ kind: 'settlement-count', subaccount: 0, ticker: 'KXA-1', settlementId: 's0', lotsYes: 300, lotsNo: 0, kalshiYes: 500, kalshiNo: 0 }]);
      expect(r.closed).toHaveLength(1);
    });
  });

  it('leaves out and names a market result with an unreadable payout, no market or no time', () => {
    const out = lotSettlements([
      mr({ ticker: 'KXA-1', yes_payout: 10_001 }, { key: 'big' }),
      mr({ ticker: 'KXA-1', yes_payout: -1 }, { key: 'neg' }),
      mr({ ticker: 'KXA-1', yes_payout: 50.5 }, { key: 'frac' }),
      mr({ ticker: 'KXA-1', yes_payout: '10000' }, { key: 'text' }),
      mr({ ticker: 'KXA-1' }, { key: 'none' }),
      mr({ yes_payout: 0 }, { key: 'noticker' }),
      mr({ ticker: 'KXA-1', yes_payout: 0 }, { key: 'notime', tsMs: null }),
      mr('not json {', { key: 'junk' }),
      mr({ ticker: 'KXA-1', yes_payout: 0 }, { key: 'ok' }),
    ]);
    expect(out.settlements.map((s) => s.id)).toEqual(['market-result|ok']);
    expect(out.skipped.map((x) => x.split(':')[0])).toEqual(['big', 'neg', 'frac', 'text', 'none', 'noticker', 'notime', 'junk']);
  });

  it('reads a yes result: 10000, the counts in 0.01 units, the time, subaccount and id', () => {
    const out = lotSettlements([rec({ ticker: 'KXA-1', market_result: 'yes', yes_count_fp: '10.00', no_count_fp: '0.00', revenue: 1000 })]);
    expect(out.skipped).toEqual([]);
    expect(out.warnings).toEqual([]);
    expect(out.settlements).toEqual([{ ticker: 'KXA-1', subaccount: 2, settledMs: utc('2026-11-26T01:00:00Z'), yesPayout: 10_000, yesCount: 1000, noCount: 0, id: 'k1' }]);
  });

  it('reads a no result as 0 and exact fractional counts', () => {
    const [s] = lotSettlements([rec({ ticker: 'KXA-1', market_result: 'no', yes_count_fp: '2.5', no_count_fp: '0.05' }, { subaccount: null })]).settlements;
    expect(s).toMatchObject({ yesPayout: 0, yesCount: 250, noCount: 5, subaccount: null });
  });

  it('reads a scalar result from its value in cents, as $0.0001', () => {
    const [s] = lotSettlements([rec({ ticker: 'KXS-1', market_result: 'scalar', value: 37, yes_count_fp: '4.00' })]).settlements;
    expect(s).toMatchObject({ yesPayout: 3700, yesCount: 400, noCount: null });
  });

  it('takes the time from the JSON when the record has none, and keeps only settlement records', () => {
    const out = lotSettlements([
      rec({ ticker: 'KXA-1', market_result: 'yes', settled_time: '2026-11-26T02:00:00Z' }, { tsMs: null }),
      rec({ amount_cents: 500 }, { kind: 'deposit', key: 'd' }),
    ]);
    expect(out.settlements.map((s) => s.settledMs)).toEqual([utc('2026-11-26T02:00:00Z')]);
    expect(out.skipped).toEqual([]);
  });

  it('leaves out and names a void, unknown, scalar-without-value, unreadable or timeless record', () => {
    const out = lotSettlements([
      rec({ ticker: 'KXA-1', market_result: '' }, { key: 'void' }),
      rec({ ticker: 'KXA-1', market_result: 'maybe' }, { key: 'unknown' }),
      rec({ ticker: 'KXA-1', market_result: 'scalar' }, { key: 'noval' }),
      rec({ ticker: 'KXA-1', market_result: 'scalar', value: 101 }, { key: 'bigval' }),
      rec('not json {', { key: 'junk' }),
      rec({ market_result: 'yes' }, { key: 'noticker' }),
      rec({ ticker: 'KXA-1', market_result: 'yes' }, { key: 'notime', tsMs: null }),
      rec({ ticker: 'KXA-1', market_result: 'yes' }, { key: 'ok' }),
    ]);
    expect(out.settlements.map((s) => s.id)).toEqual(['ok']);
    expect(out.skipped.map((x) => x.split(':')[0])).toEqual(['void', 'unknown', 'noval', 'bigval', 'junk', 'noticker', 'notime']);
    expect(out.warnings).toEqual([]);
  });

  it('keeps a record whose optional count is unreadable, with that count null and a warning (the payout is right)', () => {
    const out = lotSettlements([
      rec({ ticker: 'KXA-1', market_result: 'yes', yes_count_fp: '1.005', no_count_fp: '2.00' }, { key: 'fine3' }),
      rec({ ticker: 'KXA-1', market_result: 'no', yes_count_fp: 'abc', no_count_fp: 'x' }, { key: 'badcount' }),
      rec({ ticker: 'KXA-1', market_result: 'yes', yes_count_fp: 7 }, { key: 'number' }),
      rec({ ticker: 'KXA-1', market_result: 'yes', yes_count_fp: 'abc' }, { key: 'badandnotime', tsMs: null }),
    ]);
    expect(out.skipped.map((x) => x.split(':')[0])).toEqual(['badandnotime']);
    expect(out.settlements.map((s) => [s.id, s.yesPayout, s.yesCount, s.noCount])).toEqual([
      ['fine3', 10_000, null, 200],
      ['badcount', 0, null, null],
      ['number', 10_000, null, null],
    ]);
    expect(out.warnings).toEqual([
      'fine3: yes count finer than 0.01, count check skipped',
      'badcount: yes count unreadable, count check skipped',
      'badcount: no count unreadable, count check skipped',
      'number: yes count unreadable, count check skipped',
    ]);
  });
});
