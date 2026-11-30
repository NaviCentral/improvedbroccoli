import { describe, expect, it } from 'vitest';
import type { PrivateFill } from '../live/private-messages';
import { form8949File } from './form-8949-export';
import type { ExportRecord } from './ledger-export';

const utc = (s: string): number => Date.parse(s);

/**
 * One closed lot: `count` (0.01 contract) bought at `bp` and sold at `sp` ($0.0001), with fees in $0.000001. Cost is count x bp + bf,
 * proceeds count x sp - sf.
 */
function lot(n: number, count: number, bp: number, bf: number, sp: number, sf: number, bought = '2026-03-10T15:00:00Z', sold = '2026-06-10T15:00:00Z'): PrivateFill[] {
  const ticker = `KX${n}-26JAN01-B1`;
  const f = { orderId: `o${n}`, ticker, isTaker: true, count, subaccount: 0 };
  return [
    { ...f, tradeId: `b${n}`, outcomeSide: 'yes', yesPrice: bp, fee: bf, tsMs: utc(bought) },
    { ...f, tradeId: `s${n}`, outcomeSide: 'no', yesPrice: sp, fee: sf, tsMs: utc(sold) },
  ];
}

/** The rows' texts (description to Contracts) from the CSV, between the header and the blank line. */
function csvRows(csv: string): string[][] {
  const lines = csv.slice(1).split('\r\n');
  return lines.slice(1, lines.indexOf('')).map((l) => l.split(','));
}

describe('form8949File: rounding to the cent', () => {
  // 200 contracts-hundredths (2 contracts) x 0.5025 = 1.005 less a 0.0001 fee: proceeds 1.0049.
  it('rounds each figure half away from zero, the gain the difference of the rounded figures', () => {
    const f = form8949File(lot(1, 200, 0, 5000, 5025, 100), [], 2026); // proceeds 1.0049, cost 0.0050
    expect(csvRows(f.csv)[0]?.slice(3, 8)).toEqual(['1.00', '0.01', '', '', '0.99']);
  });

  it('rounds a half cent up and just under a half cent down', () => {
    expect(csvRows(form8949File(lot(1, 200, 0, 0, 5025, 0), [], 2026).csv)[0]?.[3]).toBe('1.01'); // 1.005
    expect(csvRows(form8949File(lot(1, 200, 0, 0, 5025, 1), [], 2026).csv)[0]?.[3]).toBe('1.00'); // 1.004999
  });

  it('rounds a negative figure away from zero, and a loss shows its minus', () => {
    // sold at 0 with a 0.005 fee: proceeds -0.005 rounds to -0.01; cost 0.40
    const f = form8949File(lot(1, 100, 4000, 0, 0, 5000), [], 2026);
    expect(csvRows(f.csv)[0]?.slice(3, 8)).toEqual(['-0.01', '0.40', '', '', '-0.41']);
    expect(csvRows(form8949File(lot(1, 100, 0, 0, 0, 4999), [], 2026).csv)[0]?.[3]).toBe('0.00'); // -0.004999
  });
});

describe('form8949File: the rows', () => {
  it('dates are mm/dd/yyyy in US Eastern: 04:30Z on 1 January is 12/31 of the year before', () => {
    const fills = lot(1, 100, 4000, 0, 5000, 0, '2026-12-01T15:00:00Z', '2027-01-01T04:30:00Z');
    const in2026 = form8949File(fills, [], 2026);
    expect(csvRows(in2026.csv)[0]?.slice(1, 3)).toEqual(['12/01/2026', '12/31/2026']);
    expect(form8949File(fills, [], 2027).rows).toBe(0);
  });

  it('puts box C before box F, each in the order of date sold, and the contracts as the shortest exact text', () => {
    const fills = [
      ...lot(1, 250, 4000, 0, 5000, 0, '2025-01-10T15:00:00Z', '2026-02-01T15:00:00Z'), // F
      ...lot(2, 100, 4000, 0, 5000, 0, '2026-01-10T15:00:00Z', '2026-03-01T15:00:00Z'), // C
      ...lot(3, 300, 4000, 0, 5000, 0, '2026-01-10T15:00:00Z', '2026-01-20T15:00:00Z'), // C, sold first
    ];
    const rows = csvRows(form8949File(fills, [], 2026).csv);
    expect(rows.map((r) => [r[8], r[9]])).toEqual([['C', '3'], ['C', '1'], ['F', '2.5']]);
    expect(rows.map((r) => r[0])).toEqual(['3 KX3-26JAN01-B1 YES', '1 KX2-26JAN01-B1 YES', '2.5 KX1-26JAN01-B1 YES']);
  });

  it('counts a lot that is not a row in leftOut', () => {
    const fills = lot(1, 1_000_000_000_000, 5000, 0, 10_000, 0); // the sale's product is past a safe integer
    expect(form8949File(fills, [], 2026)).toMatchObject({ rows: 0, leftOut: 1 });
  });
});

describe('form8949File: settlements and lots closed in parts', () => {
  it("a lot closed by a settlement record: proceeds count x $1.00, sold on the record's US Eastern date, in the totals", () => {
    const buy = lot(1, 300, 4000, 0, 0, 0)[0] as PrivateFill; // 3 contracts at 0.40, subaccount 0
    const record: ExportRecord = { kind: 'settlement', key: 'k1', tsMs: utc('2026-07-01T03:00:00Z'), subaccount: 0, json: '{"ticker":"KX1-26JAN01-B1","market_result":"yes"}' };
    const f = form8949File([buy], [record], 2026);
    expect(f).toMatchObject({ rows: 1, leftOut: 0, problems: 0 });
    expect(csvRows(f.csv)).toEqual([['3 KX1-26JAN01-B1 YES', '03/10/2026', '06/30/2026', '3.00', '1.20', '', '', '1.80', 'C', '3']]);
    expect(f.csv.split('\r\n').slice(-4)).toEqual([
      '"Total, box C (short term): 1 lot",,,3.00,1.20,,,1.80,C,',
      '"Total, box F (long term): 0 lots",,,0.00,0.00,,,0.00,F,',
      'Total: 1 lot,,,3.00,1.20,,,1.80,,',
      '',
    ]);
  });

  it('a lot closed in parts is a row for each part, "2 lots" in the totals', () => {
    const f0 = { orderId: 'o1', ticker: 'KX1-26JAN01-B1', isTaker: true, subaccount: 0, fee: 0 };
    const fills: PrivateFill[] = [
      { ...f0, tradeId: 'b1', outcomeSide: 'yes', yesPrice: 4000, count: 300, tsMs: utc('2026-03-10T15:00:00Z') },
      { ...f0, tradeId: 's1', outcomeSide: 'no', yesPrice: 5000, count: 100, tsMs: utc('2026-06-10T15:00:00Z') },
      { ...f0, tradeId: 's2', outcomeSide: 'no', yesPrice: 6000, count: 200, tsMs: utc('2026-06-11T15:00:00Z') },
    ];
    const f = form8949File(fills, [], 2026);
    expect(f.rows).toBe(2);
    expect(csvRows(f.csv).map((r) => [r[0], r[3], r[4], r[7]])).toEqual([
      ['1 KX1-26JAN01-B1 YES', '0.50', '0.40', '0.10'],
      ['2 KX1-26JAN01-B1 YES', '1.20', '0.80', '0.40'],
    ]);
    expect(f.csv.split('\r\n').slice(-2)[0]).toBe('Total: 2 lots,,,1.70,1.20,,,0.50,,');
  });
});

describe('form8949File: problems', () => {
  it('counts an unreadable fill, with no row for it', () => {
    const bad = { tradeId: 'x1', ticker: 'KX9-26JAN01-B1', count: 'many' } as unknown as PrivateFill;
    expect(form8949File([bad], [], 2026)).toMatchObject({ rows: 0, leftOut: 0, problems: 1 });
  });

  it('counts a settlement record that could not be read', () => {
    const record: ExportRecord = { kind: 'settlement', key: 'k1', tsMs: utc('2026-07-01T03:00:00Z'), subaccount: 0, json: 'not json {' };
    expect(form8949File([], [record], 2026)).toMatchObject({ rows: 0, problems: 1 });
  });

  it('is zero when everything squares', () => {
    expect(form8949File(lot(1, 100, 4000, 0, 5000, 0), [], 2026).problems).toBe(0);
  });
});

describe('form8949File: the totals', () => {
  it('are the sums of the rounded rows, by box and in all, with "1 lot"', () => {
    const fills = [
      ...lot(1, 100, 0, 5000, 5025, 0), // C: proceeds 0.5025 -> 0.50, cost 0.005 -> 0.01
      ...lot(2, 100, 0, 5000, 5025, 0, '2025-01-10T15:00:00Z', '2026-03-01T15:00:00Z'), // F: same figures
      ...lot(3, 100, 0, 5000, 5025, 0),
    ];
    const lines = form8949File(fills, [], 2026).csv.split('\r\n');
    expect(lines.slice(-4)).toEqual([
      '"Total, box C (short term): 2 lots",,,1.00,0.02,,,0.98,C,',
      '"Total, box F (long term): 1 lot",,,0.50,0.01,,,0.49,F,',
      'Total: 3 lots,,,1.50,0.03,,,1.47,,',
      '',
    ]);
  });

  it('are always there, zero when there are no rows', () => {
    const f = form8949File([], [], 2026);
    expect(f).toMatchObject({ year: 2026, rows: 0, leftOut: 0 });
    expect(f.csv.split('\r\n').slice(1)).toEqual([
      '',
      '"Total, box C (short term): 0 lots",,,0.00,0.00,,,0.00,C,',
      '"Total, box F (long term): 0 lots",,,0.00,0.00,,,0.00,F,',
      'Total: 0 lots,,,0.00,0.00,,,0.00,,',
      '',
    ]);
  });
});

describe('form8949File: the CSV and the sheet of a small case', () => {
  const f = form8949File(lot(1, 300, 4000, 0, 6000, 0), [], 2026);

  it('the CSV is a byte-order mark, the header, the row, a blank line and the totals, each line ending in CRLF', () => {
    expect(f.csv.charCodeAt(0)).toBe(0xfeff);
    expect(f.csv).toBe(
      '\uFEFF(a) Description of property,(b) Date acquired,(c) Date sold or disposed of,(d) Proceeds,(e) Cost or other basis,(f) Code,(g) Adjustment,(h) Gain or (loss),Box,Contracts\r\n' +
        '3 KX1-26JAN01-B1 YES,03/10/2026,06/10/2026,1.80,1.20,,,0.60,C,3\r\n' +
        '\r\n' +
        '"Total, box C (short term): 1 lot",,,1.80,1.20,,,0.60,C,\r\n' +
        '"Total, box F (long term): 0 lots",,,0.00,0.00,,,0.00,F,\r\n' +
        'Total: 1 lot,,,1.80,1.20,,,0.60,,\r\n',
    );
  });

  it('the sheet has the same table: a bold header, money as numbers with 0.00, (f) and (g) empty, the blank row, bold totals', () => {
    const s = f.sheet;
    expect(s).toMatchObject({ sheet: 'Form 8949 2026', stickyRows: 1, columnWidths: [36, 12, 14, 12, 14, 8, 11, 13, 5, 10] });
    expect(s.data).toHaveLength(6);
    expect(s.data[0]?.every((c) => c !== null && c.type === 'text' && c.bold === true)).toBe(true);
    expect(s.data[0]?.[7]).toEqual({ value: '(h) Gain or (loss)', type: 'text', bold: true });
    expect(s.data[1]).toEqual([
      { value: '3 KX1-26JAN01-B1 YES', type: 'text' },
      { value: '03/10/2026', type: 'text' },
      { value: '06/10/2026', type: 'text' },
      { value: 1.8, type: 'number', format: '0.00' },
      { value: 1.2, type: 'number', format: '0.00' },
      null,
      null,
      { value: 0.6, type: 'number', format: '0.00' },
      { value: 'C', type: 'text' },
      { value: 3, type: 'number' },
    ]);
    expect(s.data[2]).toEqual([]);
    expect(s.data[3]).toEqual([
      { value: 'Total, box C (short term): 1 lot', type: 'text', bold: true },
      null,
      null,
      { value: 1.8, type: 'number', format: '0.00', bold: true },
      { value: 1.2, type: 'number', format: '0.00', bold: true },
      null,
      null,
      { value: 0.6, type: 'number', format: '0.00', bold: true },
      { value: 'C', type: 'text', bold: true },
      null,
    ]);
    expect(s.data[5]?.[8]).toBeNull(); // the overall total has no box
  });
});
