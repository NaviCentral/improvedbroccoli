import { describe, expect, it } from 'vitest';
import { readKalshiTransactions, type KalshiFileRead } from './kalshi-transactions';

const HEADER = [
  'subtrader_id',
  'type',
  'quantity_fp',
  'market_ticker',
  'side',
  'entry_price_dollars',
  'exit_price_dollars',
  'open_fees_dollars',
  'close_fees_dollars',
  'realized_pnl_without_fees_dollars',
  'realized_pnl_with_fees_dollars',
  'close_timestamp',
  'open_timestamp',
];
const GOOD: Record<string, string> = {
  subtrader_id: '00000000-aaaa-bbbb-cccc-000000000001',
  type: 'trade',
  quantity_fp: '3.00',
  market_ticker: 'KXTEST-26DEC01-T5',
  side: 'yes',
  entry_price_dollars: '0.40000000',
  exit_price_dollars: '0.55000000',
  open_fees_dollars: '0.02000000',
  close_fees_dollars: '0.01500000',
  realized_pnl_without_fees_dollars: '0.45000000',
  realized_pnl_with_fees_dollars: '0.41500000',
  close_timestamp: '2026-03-02T10:00:00-05:00',
  open_timestamp: '2026-03-01T09:30:00-05:00',
};
const csv = (rows: string[], header = HEADER.join(',')): string => [header, ...rows].join('\n');
const line = (over: Record<string, string> = {}): string => HEADER.map((h) => over[h] ?? GOOD[h] ?? '').join(',');
const read = (text: string): Extract<KalshiFileRead, { ok: true }> => {
  const r = readKalshiTransactions(text);
  if (!r.ok) throw new Error(r.reason);
  return r;
};
const reasonOf = (over: Record<string, string>): string => read(csv([line(over)])).unreadable[0]?.reason ?? '';
const msOf = (time: string): number => read(csv([line({ close_timestamp: time })])).rows[0]?.closedMs ?? NaN;

describe('readKalshiTransactions', () => {
  it('reads a good file to exact units: a BOM never read as data, CRLF, quoted fields, columns reordered, an extra column', () => {
    const order = [...HEADER].reverse();
    const text =
      '﻿' +
      [[...order, 'note'].join(','), [...order.map((h) => (h === 'subtrader_id' ? '"u,1""A"""' : (GOOD[h] ?? ''))), 'x'].join(',')].join('\r\n') +
      '\r\n';
    const r = read(text);
    expect(r.unreadable).toEqual([]);
    expect(r.rows).toEqual([
      {
        line: 2,
        subtrader: 'u,1"A"',
        ticker: GOOD.market_ticker,
        side: 'yes',
        count: 300,
        entry: 40_000_000n,
        exit: 55_000_000n,
        openFee: 2_000_000n,
        closeFee: 1_500_000n,
        pnlWithoutFees: 45_000_000n,
        pnlWithFees: 41_500_000n,
        openedMs: Date.UTC(2026, 2, 1, 14, 30),
        closedMs: Date.UTC(2026, 2, 2, 15, 0),
      },
    ]);
  });

  // Builds two files of 200,000 rows: about 2.5 s alone, more while the whole suite shares the PC, so not the 5 s default.
  it('refuses an empty file, a file over 200,000 rows and a file missing a column', () => {
    expect(readKalshiTransactions(' \r\n ')).toEqual({ ok: false, reason: 'The file is empty.' });
    expect(readKalshiTransactions('﻿')).toEqual({ ok: false, reason: 'The file is empty.' });
    expect(readKalshiTransactions(csv([line({ subtrader_id: '"abc' })]))).toEqual({
      ok: false,
      reason: 'The file ends inside a quoted value; it may be cut short.',
    });
    expect(readKalshiTransactions(csv(new Array<string>(200_001).fill(line())))).toEqual({
      ok: false,
      reason: "The file has more than 200,000 rows; Kalshi's yearly file is far smaller.",
    });
    expect(read(csv(new Array<string>(200_000).fill(line()))).rows).toHaveLength(200_000);
    expect(readKalshiTransactions(csv([], HEADER.filter((h) => h !== 'quantity_fp').join(',')))).toEqual({
      ok: false,
      reason: "This isn't Kalshi's transactions file: it has no quantity_fp column.",
    });
    expect(readKalshiTransactions(csv([], ' Subtrader_ID , type ,x'))).toEqual({
      ok: false,
      reason: "This isn't Kalshi's transactions file: it has no quantity_fp column.",
    });
  }, 20_000);

  it('skips a blank record and any case of the header and type', () => {
    const r = read(csv(['', ' , ,,,,,,,,,,,', line({ type: ' TRADE ', side: 'NO' })], HEADER.join(',').toUpperCase()));
    expect(r.unreadable).toEqual([]);
    expect(r.rows.map((x) => [x.line, x.side])).toEqual([[4, 'no']]);
  });

  it('gives line numbers as the physical line a record starts on, past a quoted line break', () => {
    const r = read(csv([line({ subtrader_id: '"a\nb"' }), line({ quantity_fp: 'x' }), line()]));
    expect(r.rows.map((x) => x.line)).toEqual([2, 5]);
    expect(r.unreadable.map((x) => x.line)).toEqual([4]);
  });

  it('says why a record is unreadable, one reason each, naming the first bad value', () => {
    expect(read(csv(['a,b,c'])).unreadable[0]?.reason).toBe('it has 3 fields; the header has 13');
    expect(read(csv(['a'])).unreadable[0]?.reason).toBe('it has 1 field; the header has 13');
    expect(reasonOf({ type: 'settlement' })).toBe('its type is "settlement", not trade, so it isn\'t compared');
    expect(reasonOf({ type: 'x'.repeat(40) })).toBe(`its type is "${'x'.repeat(30)}", not trade, so it isn't compared`);
    expect(reasonOf({ subtrader_id: 'u'.repeat(101) })).toBe('the subtrader_id is longer than 100 characters');
    expect(reasonOf({ quantity_fp: 'abc' })).toBe('the count "abc" can\'t be read');
    expect(reasonOf({ quantity_fp: '1.005' })).toBe('the count "1.005" is finer than 0.01');
    expect(reasonOf({ quantity_fp: '0.00' })).toBe('the count is zero');
    expect(reasonOf({ market_ticker: 'A B' })).toBe('the market_ticker "A B" can\'t be read');
    expect(reasonOf({ market_ticker: '"KX,T_1"' })).toBe('the market_ticker "KX,T_1" can\'t be read');
    expect(reasonOf({ market_ticker: '"-KX"' })).toBe('the market_ticker "-KX" can\'t be read');
    expect(reasonOf({ market_ticker: '' })).toBe('the market_ticker "" can\'t be read');
    expect(reasonOf({ side: 'maybe' })).toBe('the side "maybe" can\'t be read');
    expect(reasonOf({ entry_price_dollars: 'x', exit_price_dollars: 'y' })).toBe('the entry_price_dollars "x" can\'t be read');
    expect(reasonOf({ exit_price_dollars: '1.00000001' })).toBe('the exit_price_dollars "1.00000001" can\'t be read');
    expect(reasonOf({ entry_price_dollars: '-0.1' })).toBe('the entry_price_dollars "-0.1" can\'t be read');
    expect(reasonOf({ open_fees_dollars: '-0.01' })).toBe('the open_fees_dollars "-0.01" can\'t be read');
    expect(reasonOf({ close_fees_dollars: '0.123456789' })).toBe('the close_fees_dollars "0.123456789" can\'t be read');
    expect(reasonOf({ realized_pnl_with_fees_dollars: 'n/a' })).toBe('the realized_pnl_with_fees_dollars "n/a" can\'t be read');
    expect(reasonOf({ close_timestamp: '2026-03-02T10:00:00' })).toBe('the close_timestamp "2026-03-02T10:00:00" can\'t be read');
    expect(reasonOf({ open_timestamp: '2026-02-30T10:00:00Z' })).toBe('the open_timestamp "2026-02-30T10:00:00Z" can\'t be read');
    expect(reasonOf({ market_ticker: 'x'.repeat(201) })).toContain('the market_ticker "');
  });

  it('reads money to $0.00000001, with any sign for the P&L', () => {
    const r = read(csv([line({ entry_price_dollars: '1', exit_price_dollars: '0', realized_pnl_without_fees_dollars: '-0.3', realized_pnl_with_fees_dollars: '-0.30000001' })])).rows[0];
    expect([r?.entry, r?.exit, r?.pnlWithoutFees, r?.pnlWithFees]).toEqual([100_000_000n, 0n, -30_000_000n, -30_000_001n]);
  });

  it('reads each time form to its exact millisecond', () => {
    const base = Date.UTC(2026, 6, 4, 12, 0, 0);
    expect(msOf('2026-07-04T08:00:00-04:00')).toBe(base);
    expect(msOf('2026-07-04T07:00:00-0500')).toBe(base);
    expect(msOf('2026-07-04T17:30:00+05:30')).toBe(base);
    expect(msOf('2026-07-04T12:00:00Z')).toBe(base);
    expect(msOf('2026-07-04 12:00:00Z')).toBe(base);
    expect(msOf('2026-07-04T08:00:00.123456789-04:00')).toBe(base + 123);
    expect(msOf('2026-07-04T12:00:00.5Z')).toBe(base + 500);
  });
});
