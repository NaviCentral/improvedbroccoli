import { describe, expect, it } from 'vitest';
import type { PrivateFill } from '../live/private-messages';
import type { KalshiLotRow } from './kalshi-transactions';
import type { ExportRecord } from './ledger-export';
import { checkKalshiFile, matchKalshiRows } from './records-check';
import { recordsYear, yearCredits } from './records-year';

const utc = (s: string): number => Date.parse(s);
const KXA = 'KXA-26JAN01-B1';
const OPEN = '2026-03-10T15:00:00Z'; // 11:00:00 Eastern (daylight time began 8 March)
const CLOSE = '2026-03-12T15:00:00Z';

const fill = (id: string, side: 'yes' | 'no', count: number, price: number, at: string, fee = 0, ticker = KXA, subaccount = 0): PrivateFill => ({
  tradeId: id, orderId: `o-${id}`, ticker, isTaker: true, outcomeSide: side, yesPrice: price, count, fee, tsMs: utc(at), subaccount,
});
/** 3 contracts bought at 0.40 (fee 0.021), sold at 0.60 (fee 0.020): a lot of entry 0.40, exit 0.60, P&L 0.60 before fees and 0.559 after. */
const pair = (n = '1', ticker = KXA, subaccount = 0, open = OPEN, close = CLOSE): PrivateFill[] => [
  fill(`b${n}`, 'yes', 300, 4000, open, 21_000, ticker, subaccount),
  fill(`s${n}`, 'no', 300, 6000, close, 20_000, ticker, subaccount),
];

/** Kalshi's row for the pair above (money in $0.00000001), over-ridden as the test needs. */
const row = (over: Partial<KalshiLotRow> = {}): KalshiLotRow => ({
  line: 2, subtrader: 'aaaaaaaa-0000-4000-8000-000000000001', ticker: KXA, side: 'yes', count: 300,
  entry: 40_000_000n, exit: 60_000_000n, openFee: 2_100_000n, closeFee: 2_000_000n, pnlWithoutFees: 60_000_000n, pnlWithFees: 55_900_000n,
  openedMs: utc(OPEN), closedMs: utc(CLOSE), ...over,
});

const check = (fills: PrivateFill[], rows: KalshiLotRow[], year = 2026, records: ExportRecord[] = [], unreadable: { line: number; reason: string }[] = []) =>
  matchKalshiRows(fills, records, { rows, unreadable }, year);
const rec = (kind: string, key: string, json: unknown, over: Partial<ExportRecord> = {}): ExportRecord => ({ kind, key, tsMs: null, subaccount: null, json: JSON.stringify(json), ...over });
const credit = (id: string, status: string, amount: string, at = '2026-03-20T12:00:00Z'): ExportRecord => rec('credit', id, { credit_id: id, status, amount_dollars: amount }, { tsMs: utc(at) });

describe('matchKalshiRows: pairs', () => {
  it('matches an exact pair and agrees on the totals', () => {
    const c = check(pair(), [row()]);
    expect(c).toMatchObject({ year: 2026, rows: 1, otherYears: 0, through: '2026-03-31', afterFile: 0, matched: 1, different: 0, onlyKalshi: 0, onlyImprovedbroccoli: 0, totalsAgree: true });
    expect(c.kalshi).toEqual({ withFees: '0.559', withoutFees: '0.60', fees: '0.041' });
    expect(c.improvedbroccoli).toEqual(c.kalshi);
    expect(c.lots).toEqual({ count: 0, lines: [] });
  });

  it('a fee $0.00002 off is different, in words; one $0.000005 off is matched', () => {
    const off = check(pair(), [row({ closeFee: 2_002_000n, pnlWithFees: 55_898_000n })]);
    expect(off).toMatchObject({ matched: 0, different: 1 });
    expect(off.lots.lines).toEqual([
      { status: 'different', market: KXA, side: 'yes', count: '3', opened: '2026-03-10 11:00:00', closed: '2026-03-12 11:00:00', what: 'close fee: Kalshi 0.02002, improvedbroccoli 0.02; P&L with fees: Kalshi 0.55898, improvedbroccoli 0.559' },
    ]);
    expect(check(pair(), [row({ closeFee: 2_000_500n, pnlWithFees: 55_899_500n })])).toMatchObject({ matched: 1, different: 0 });
  });

  it('names a price and the P&L before fees that differ', () => {
    const c = check(pair(), [row({ entry: 40_010_000n, pnlWithoutFees: 59_990_000n })]);
    expect(c.lots.lines[0]?.what).toBe('entry price: Kalshi 0.4001, improvedbroccoli 0.40; P&L before fees: Kalshi 0.5999, improvedbroccoli 0.60');
  });

  it('a close second that differs is paired by its open second: different, with both times', () => {
    const c = check(pair(), [row({ closedMs: utc(CLOSE) + 5000 })]);
    expect(c).toMatchObject({ matched: 0, different: 1, onlyKalshi: 0, onlyImprovedbroccoli: 0 });
    expect(c.lots.lines[0]?.what).toBe('closed: Kalshi 2026-03-12 11:00:05, improvedbroccoli 2026-03-12 11:00:00');
  });

  it('an open second that differs is paired by its close second', () => {
    const c = check(pair(), [row({ openedMs: utc(OPEN) - 2000 })]);
    expect(c.different).toBe(1);
    expect(c.lots.lines[0]?.what).toBe('opened: Kalshi 2026-03-10 10:59:58, improvedbroccoli 2026-03-10 11:00:00');
  });

  it('a few milliseconds inside the same second still match', () => {
    expect(check(pair(), [row({ openedMs: utc(OPEN) + 900, closedMs: utc(CLOSE) + 400 })])).toMatchObject({ matched: 1, different: 0 });
  });

  it('pairs two lots of one key by their times, whatever the order of the rows', () => {
    const fills = [...pair('1'), ...pair('2', KXA, 0, '2026-03-10T16:00:00Z', '2026-03-12T16:00:00Z')];
    const later = row({ line: 2, openedMs: utc('2026-03-10T16:00:00Z'), closedMs: utc('2026-03-12T16:00:00Z') });
    const earlier = row({ line: 3 });
    expect(check(fills, [later, earlier])).toMatchObject({ matched: 2, different: 0, onlyKalshi: 0, onlyImprovedbroccoli: 0 });
  });

  it('lists a row only Kalshi has, then a lot only improvedbroccoli has', () => {
    const c = check(pair('1', 'KXB'), [row()]);
    expect(c).toMatchObject({ matched: 0, onlyKalshi: 1, onlyImprovedbroccoli: 1, totalsAgree: true });
    expect(c.lots.lines.map((l) => [l.status, l.market, l.what])).toEqual([['only-kalshi', KXA, ''], ['only-improvedbroccoli', 'KXB', '']]);
    expect(c.lots.lines[0]).toMatchObject({ side: 'yes', count: '3', opened: '2026-03-10 11:00:00', closed: '2026-03-12 11:00:00' });
  });

  it('lists the different ones first, then only Kalshi, then only improvedbroccoli, each by close time', () => {
    const fills = [...pair('1', 'KXB', 0, '2026-03-02T15:00:00Z', '2026-03-03T15:00:00Z'), ...pair('2', 'KXC', 0, '2026-03-04T15:00:00Z', '2026-03-05T15:00:00Z'), ...pair('3'), ...pair('4', 'KXD')];
    const rows = [
      row({ line: 2, ticker: 'KXE', closedMs: utc('2026-03-09T15:00:00Z') }),
      row({ line: 3, ticker: 'KXF', closedMs: utc('2026-03-08T15:00:00Z') }),
      row({ line: 4, closeFee: 9_000_000n, pnlWithFees: 49_000_000n }),
      row({ line: 5, ticker: 'KXD', closeFee: 9_000_000n, pnlWithFees: 49_000_000n }),
    ];
    const c = check(fills, rows);
    expect(c.lots.lines.map((l) => `${l.status} ${l.market}`)).toEqual(['different KXA-26JAN01-B1', 'different KXD', 'only-kalshi KXF', 'only-kalshi KXE', 'only-improvedbroccoli KXB', 'only-improvedbroccoli KXC']);
  });
});

describe('matchKalshiRows: pairing', () => {
  it("two identical rows against one lot: one matched, one only Kalshi's; one row against two identical lots: one matched, one only improvedbroccoli's", () => {
    expect(check(pair(), [row({ line: 2 }), row({ line: 3 })])).toMatchObject({ matched: 1, onlyKalshi: 1, onlyImprovedbroccoli: 0 });
    expect(check([...pair('1'), ...pair('2')], [row()])).toMatchObject({ matched: 1, onlyKalshi: 0, onlyImprovedbroccoli: 1 });
  });

  it("the key includes the count and the side: a different one is only Kalshi's plus only improvedbroccoli's", () => {
    expect(check(pair(), [row({ count: 200 })])).toMatchObject({ matched: 0, different: 0, onlyKalshi: 1, onlyImprovedbroccoli: 1 });
    expect(check(pair(), [row({ side: 'no' })])).toMatchObject({ matched: 0, different: 0, onlyKalshi: 1, onlyImprovedbroccoli: 1 });
  });

  it('names the exit price alone, and the open fee alone', () => {
    expect(check(pair(), [row({ exit: 60_010_000n })]).lots.lines[0]?.what).toBe('exit price: Kalshi 0.6001, improvedbroccoli 0.60');
    expect(check(pair(), [row({ openFee: 2_110_000n })]).lots.lines[0]?.what).toBe('open fee: Kalshi 0.0211, improvedbroccoli 0.021');
  });

  it('a fee $0.00001 off matches, $0.0000101 off differs', () => {
    expect(check(pair(), [row({ closeFee: 2_001_000n, pnlWithFees: 55_899_000n })])).toMatchObject({ matched: 1, different: 0 });
    expect(check(pair(), [row({ closeFee: 2_001_010n, pnlWithFees: 55_898_990n })])).toMatchObject({ matched: 0, different: 1 });
  });

  it('lots and rows at equal times in a different order still pair crosswise: both match', () => {
    const lot = (id: string, price: number, side: 'yes' | 'no', at: string): PrivateFill => fill(id, side, 300, price, at);
    const fills = [lot('b1', 4000, 'yes', OPEN), lot('b2', 4100, 'yes', OPEN), lot('s1', 6000, 'no', CLOSE), lot('s2', 6000, 'no', CLOSE)];
    const zero = { openFee: 0n, closeFee: 0n };
    const rows = [
      row({ line: 2, entry: 41_000_000n, pnlWithoutFees: 57_000_000n, pnlWithFees: 57_000_000n, ...zero }),
      row({ line: 3, pnlWithFees: 60_000_000n, ...zero }),
    ];
    expect(check(fills, rows)).toMatchObject({ matched: 2, different: 0, onlyKalshi: 0, onlyImprovedbroccoli: 0 });
  });
});

describe('matchKalshiRows: kinds of lot', () => {
  it("a NO lot's prices are in NO terms", () => {
    const fills = [fill('b', 'no', 200, 3000, OPEN, 10_000), fill('s', 'yes', 200, 2000, CLOSE, 8_000)]; // NO bought at 0.70, sold at 0.80
    const r = row({ side: 'no', count: 200, entry: 70_000_000n, exit: 80_000_000n, openFee: 1_000_000n, closeFee: 800_000n, pnlWithoutFees: 20_000_000n, pnlWithFees: 18_200_000n });
    expect(check(fills, [r])).toMatchObject({ matched: 1, different: 0, onlyKalshi: 0, onlyImprovedbroccoli: 0 });
  });

  it("a lot settled: exit price 1, no close fee, closed at the settlement's time", () => {
    const settle = rec('settlement', 's1', { ticker: KXA, market_result: 'yes', yes_count_fp: '1.00', no_count_fp: '0.00' }, { subaccount: 0, tsMs: utc('2026-05-10T12:00:00Z') });
    const r = row({ count: 100, entry: 30_000_000n, exit: 100_000_000n, openFee: 0n, closeFee: 0n, pnlWithoutFees: 70_000_000n, pnlWithFees: 70_000_000n, openedMs: utc('2026-05-01T15:00:00Z'), closedMs: utc('2026-05-10T12:00:00Z') });
    const c = check([fill('b', 'yes', 100, 3000, '2026-05-01T15:00:00Z')], [r], 2026, [settle]);
    expect(c).toMatchObject({ matched: 1, different: 0, through: '2026-05-31', totalsAgree: true });
    expect(c.improvedbroccoli.withFees).toBe('0.70');
  });

  it('shows a fraction of a contract as exact text', () => {
    const c = check([], [row({ count: 250 })]);
    expect(c.lots.lines[0]?.count).toBe('2.5');
  });
});

describe('matchKalshiRows: the year and the last day the file covers', () => {
  it("counts rows of other years, and puts a row in the year of its US Eastern close", () => {
    const newYear = row({ line: 3, closedMs: utc('2027-01-01T04:30:00Z') }); // 31 December 2026, 23:30 Eastern
    const c = check([], [row({ line: 2, closedMs: utc('2025-11-01T15:00:00Z') }), newYear], 2026);
    expect(c).toMatchObject({ rows: 1, otherYears: 1, through: '2026-12-31' });
  });

  it("`through` is the end of the month of the latest close; improvedbroccoli's later lots are counted, not compared", () => {
    const fills = [...pair('1'), ...pair('2', 'KXB', 0, '2026-04-01T15:00:00Z', '2026-04-02T15:00:00Z')];
    const c = check(fills, [row()]);
    expect(c).toMatchObject({ through: '2026-03-31', afterFile: 1, matched: 1, onlyImprovedbroccoli: 0, totalsAgree: true });
    expect(c.improvedbroccoli.withFees).toBe('0.559');
  });

  it("US Eastern month ends: a lot closed at 23:30 on the last day is compared, one at 00:30 the next day is after the file", () => {
    const fills = [...pair('1'), ...pair('2', 'KXB', 0, '2026-03-30T15:00:00Z', '2026-04-01T03:30:00Z'), ...pair('3', 'KXC', 0, '2026-03-30T15:00:00Z', '2026-04-01T04:30:00Z')];
    expect(check(fills, [row()])).toMatchObject({ through: '2026-03-31', matched: 1, onlyImprovedbroccoli: 1, afterFile: 1 });
  });

  it('a leap February ends on the 29th', () => {
    expect(check([], [row({ openedMs: utc('2028-02-01T15:00:00Z'), closedMs: utc('2028-02-02T15:00:00Z') })], 2028).through).toBe('2028-02-29');
  });

  it('with no row in the year, `through` is null, every lot of the year is counted after the file, and the totals do not agree', () => {
    const c = check(pair(), [row({ closedMs: utc('2025-03-12T15:00:00Z') })]);
    expect(c).toMatchObject({ rows: 0, otherYears: 1, through: null, afterFile: 1, matched: 0, onlyImprovedbroccoli: 0, totalsAgree: false });
    expect(c.improvedbroccoli).toEqual({ withFees: '0.00', withoutFees: '0.00', fees: '0.00' });
  });
});

describe('matchKalshiRows: totals, credits and subtraders', () => {
  it('the totals agree within a cent and not beyond it', () => {
    expect(check(pair(), [row({ closeFee: 2_900_000n, pnlWithFees: 55_000_000n })]).totalsAgree).toBe(true); // 0.009 off in each
    const far = check(pair(), [row({ closeFee: 4_100_000n, pnlWithFees: 53_800_000n })]);
    expect(far.totalsAgree).toBe(false); // 0.021 off
    expect(far.kalshi).toEqual({ withFees: '0.538', withoutFees: '0.60', fees: '0.062' });
  });

  it('the before-fees total alone off by more than $0.01 disagrees; off by exactly $0.01 agrees', () => {
    expect(check(pair(), [row({ pnlWithoutFees: 61_000_000n })]).totalsAgree).toBe(true);
    expect(check(pair(), [row({ pnlWithoutFees: 61_000_001n })]).totalsAgree).toBe(false);
  });

  it("a row nobody has still counts in Kalshi's totals", () => {
    expect(check([], [row()])).toMatchObject({ totalsAgree: false, kalshi: { withFees: '0.559' }, improvedbroccoli: { withFees: '0.00' } });
  });

  it("the year's applied credits, and Kalshi's total with them", () => {
    const records = [credit('c1', 'applied', '0.56'), credit('c2', 'applied', '0.001234'), credit('c3', 'pending', '9'), credit('c4', 'applied', '5', '2025-04-01T12:00:00Z')];
    const c = check(pair(), [row()], 2026, records);
    expect(c.credits).toBe('0.561234');
    expect(c.kalshiWithCredits).toBe('1.120234');
  });

  it("credits after the file's last day aren't counted, and an unreadable one is counted in creditsUnreadable", () => {
    const noTime = rec('credit', 'c9', { credit_id: 'c9', status: 'applied', amount_dollars: '3' });
    const records = [credit('c1', 'applied', '0.56'), credit('c2', 'applied', '7', '2026-04-01T12:00:00Z'), noTime];
    const c = check(pair(), [row()], 2026, records);
    expect(c).toMatchObject({ credits: '0.56', kalshiWithCredits: '1.119', creditsUnreadable: 1 });
    expect(check([], [], 2026, records)).toMatchObject({ credits: '0.00', creditsUnreadable: 0 });
  });

  it('with no credits, they are 0.00 and the total is Kalshi\'s own', () => {
    expect(check(pair(), [row()])).toMatchObject({ credits: '0.00', kalshiWithCredits: '0.559' });
  });

  it("each subtrader's rows and the subaccounts of the lots they matched, most rows first", () => {
    const fills = [...pair('1', KXA, 0), ...pair('2', 'KXB', 1), ...pair('3', 'KXC', 0)];
    const a = 'aaaaaaaa-0000-4000-8000-000000000001';
    const b = 'bbbbbbbb-0000-4000-8000-000000000002';
    const c = 'cccccccc-0000-4000-8000-000000000003';
    const rows = [
      row({ line: 2, subtrader: b }),
      row({ line: 3, subtrader: a, ticker: 'KXB' }),
      row({ line: 4, subtrader: a, ticker: 'KXC' }),
      row({ line: 5, subtrader: c, ticker: 'KXZ' }),
    ];
    expect(check(fills, rows).subtraders).toEqual([
      { id: a, rows: 2, subaccounts: [0, 1] },
      { id: b, rows: 1, subaccounts: [0] },
      { id: c, rows: 1, subaccounts: [] },
    ]);
  });
});

describe('matchKalshiRows: the lines the page shows', () => {
  it('unreadable lines are worded and capped at 200, the count in full', () => {
    const lines = Array.from({ length: 250 }, (_, i) => ({ line: i + 2, reason: i === 0 ? "type is 'split'" : 'quantity_fp is not a number.' }));
    const c = check([], [], 2026, [], lines);
    expect(c.unreadable.count).toBe(250);
    expect(c.unreadable.lines).toHaveLength(200);
    expect(c.unreadable.lines.slice(0, 2)).toEqual(["Line 2: type is 'split'.", 'Line 3: quantity_fp is not a number.']);
  });

  it('lists at most 500 lots with the full count', () => {
    const rows = Array.from({ length: 501 }, (_, i) => row({ line: i + 2, closedMs: utc(CLOSE) + i * 1000 }));
    const c = check([], rows);
    expect(c.onlyKalshi).toBe(501);
    expect(c.lots.count).toBe(501);
    expect(c.lots.lines).toHaveLength(500);
  });
});

describe('yearCredits', () => {
  const records = [credit('c1', 'applied', '0.5600'), credit('c2', 'pending', '1'), rec('credit', 'c3', '{oops') ];

  it("leaves out credits after `through`, but keeps one with no time as unreadable", () => {
    const noTime = rec('credit', 'c9', { status: 'applied', amount_dollars: '3' });
    const later = credit('c2', 'applied', '7', '2026-04-01T12:00:00Z');
    expect(yearCredits([credit('c1', 'applied', '1'), later, noTime], 2026, '2026-03-31')).toEqual({ total: 1_000_000n, applied: 1, notApplied: 0, unreadable: 1 });
  });

  it('adds the applied ones in $0.000001 and counts the rest', () => {
    const bad: ExportRecord = { kind: 'credit', key: 'c3', tsMs: utc('2026-04-01T12:00:00Z'), subaccount: null, json: '{oops' };
    expect(yearCredits([records[0] as ExportRecord, records[1] as ExportRecord, bad], 2026)).toEqual({ total: 560_000n, applied: 1, notApplied: 1, unreadable: 1 });
    expect(yearCredits(records.slice(0, 2), 2025)).toEqual({ total: 0n, applied: 0, notApplied: 0, unreadable: 0 });
  });

  it("is what the year's figures show", () => {
    const y = recordsYear([], records.slice(0, 2), 2026, utc('2026-11-25T12:00:00Z'));
    expect(y.credits).toEqual({ total: '0.56', applied: 1, notApplied: 1, unreadable: 0 });
  });
});

describe('checkKalshiFile', () => {
  const HEADER = 'subtrader_id,type,quantity_fp,market_ticker,side,entry_price_dollars,exit_price_dollars,open_fees_dollars,close_fees_dollars,realized_pnl_without_fees_dollars,realized_pnl_with_fees_dollars,close_timestamp,open_timestamp';
  const LINE = `aaaaaaaa-0000-4000-8000-000000000001,trade,3.00,${KXA},yes,0.40000000,0.60000000,0.02100000,0.02000000,0.60000000,0.55900000,2026-03-12T11:00:00-04:00,2026-03-10T11:00:00-04:00`;

  it('reads a small file and checks it', () => {
    const out = checkKalshiFile(pair(), [], `${HEADER}\n${LINE}\n`, 2026);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.check).toMatchObject({ rows: 1, matched: 1, different: 0, through: '2026-03-31', totalsAgree: true });
  });

  it("gives the reader's reason when it refuses the file", () => {
    const out = checkKalshiFile(pair(), [], 'a,b,c\n1,2,3\n', 2026);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason.length).toBeGreaterThan(0);
  });

  it('never throws: whatever goes wrong is the one plain reason', () => {
    expect(checkKalshiFile(pair(), null as never, `${HEADER}\n${LINE}\n`, 2026)).toEqual({ ok: false, reason: "The check couldn't be worked out." });
  });
});
