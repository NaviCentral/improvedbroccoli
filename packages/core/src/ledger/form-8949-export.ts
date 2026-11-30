/**
 * A tax year's Form 8949 export (Kenning's decision 65; docs/ledger.md, "As built (the Form 8949 export, the records phase's step 5)"): the year's rows as the CSV's text and
 * the Excel sheet, the same table in each. Pure code: nothing is read from disk or the network, and nothing is ever logged (the rows are
 * account data). It may throw on an unexpected error; the request then fails and nothing is written.
 *
 * Each row is to the cent (the owner, 2026-11-25): proceeds and cost basis (in $0.000001) are each rounded to the cent half away from
 * zero, the gain is their difference, and the totals are the sums of the rounded rows. All of it in BigInt, never a float. Dates are
 * mm/dd/yyyy (US Eastern, as `form8949Rows` dates them). Box C rows come first, then box F. A data report, not tax advice.
 */
import type { ExportCell, ExportSheet, Form8949File } from '@improvedbroccoli/protocol';
import type { PrivateFill } from '../live/private-messages';
import { countText, form8949Rows, lotSettlements, type Form8949Row } from './form-8949';
import type { ExportRecord } from './ledger-export';
import { buildLots } from './lots';

const COLUMNS = [
  '(a) Description of property',
  '(b) Date acquired',
  '(c) Date sold or disposed of',
  '(d) Proceeds',
  '(e) Cost or other basis',
  '(f) Code',
  '(g) Adjustment',
  '(h) Gain or (loss)',
  'Box',
  'Contracts',
];
const COLUMN_WIDTHS = [36, 12, 14, 12, 14, 8, 11, 13, 5, 10];
/** A cent in $0.000001. */
const CENT = 10_000n;

/** $0.000001 to whole cents, rounded half away from zero. */
function roundCents(units: number): bigint {
  const n = BigInt(units);
  return n < 0n ? -((-n + CENT / 2n) / CENT) : (n + CENT / 2n) / CENT;
}

/** Cents as dollar text with two decimals and no separators: "1234.57", "-3.00", "0.00". */
function dollarText(cents: bigint): string {
  const abs = cents < 0n ? -cents : cents;
  return `${cents < 0n ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}

/** yyyy-mm-dd as mm/dd/yyyy. */
const usDate = (d: string): string => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;

interface Line {
  /** Ten texts, in the columns' order ('' for empty). */
  texts: string[];
  /** Whether the sheet shows the line's cells in bold (the totals). */
  bold: boolean;
}

interface Table {
  lines: Line[];
}

function csvField(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const FORMULA_START = /^[=+\-@\t\r]/;
/** Text columns: description, dates, box; the totals' labels (column 0). Money and Contracts never get the guard. */
const TEXT_COLUMNS = new Set([0, 1, 2, 8]);

const MONEY_COLUMNS = new Set([3, 4, 7]);

/** The table: the rows (box C then F), a blank line, and the three totals. */
function table(rows: readonly Form8949Row[]): Table {
  const ordered = [...rows.filter((r) => r.box === 'C'), ...rows.filter((r) => r.box === 'F')];
  const lines: Line[] = [];
  const sums = { C: { n: 0, p: 0n, c: 0n }, F: { n: 0, p: 0n, c: 0n } };
  for (const r of ordered) {
    const p = roundCents(r.proceeds);
    const c = roundCents(r.cost);
    const s = sums[r.box];
    s.n += 1;
    s.p += p;
    s.c += c;
    lines.push({ texts: [r.description, usDate(r.acquired), usDate(r.sold), dollarText(p), dollarText(c), '', '', dollarText(p - c), r.box, countText(r.count)], bold: false });
  }
  const lots = (n: number): string => `${n} ${n === 1 ? 'lot' : 'lots'}`;
  const total = (label: string, n: number, p: bigint, c: bigint, box: string): Line => ({
    texts: [`${label}: ${lots(n)}`, '', '', dollarText(p), dollarText(c), '', '', dollarText(p - c), box, ''],
    bold: true,
  });
  const all = { n: sums.C.n + sums.F.n, p: sums.C.p + sums.F.p, c: sums.C.c + sums.F.c };
  return {
    lines: [
      ...lines,
      { texts: [], bold: false }, // the blank line
      total('Total, box C (short term)', sums.C.n, sums.C.p, sums.C.c, 'C'),
      total('Total, box F (long term)', sums.F.n, sums.F.p, sums.F.c, 'F'),
      total('Total', all.n, all.p, all.c, ''),
    ],
  };
}

function csvOf(t: Table): string {
  const out: string[] = [COLUMNS.map(csvField).join(',')];
  for (const line of t.lines) {
    out.push(line.texts.map((text, i) => csvField(TEXT_COLUMNS.has(i) && FORMULA_START.test(text) ? `'${text}` : text)).join(','));
  }
  return `\uFEFF${out.join('\r\n')}\r\n`;
}

function sheetOf(t: Table, year: number): ExportSheet {
  const data: ExportCell[][] = [COLUMNS.map((name): ExportCell => ({ value: name, type: 'text', bold: true }))];
  for (const line of t.lines) {
    data.push(
      line.texts.map((text, i): ExportCell => {
        if (text === '') return null;
        const bold = line.bold ? { bold: true } : {};
        if (MONEY_COLUMNS.has(i)) return { value: Number(text), type: 'number', format: '0.00', ...bold };
        if (i === 9) return { value: Number(text), type: 'number', ...bold };
        return { value: text, type: 'text', ...bold };
      }),
    );
  }
  return { sheet: `Form 8949 ${year}`, data, columnWidths: COLUMN_WIDTHS, stickyRows: 1 };
}

/**
 * The tax year's Form 8949 file from the ledger's fills and records (what `LedgerStore.exportSource()` returns): `rows` is the number of
 * lots written, `leftOut` the year's lots that couldn't be rows (listed under the year's problems in the Records section).
 */
export function form8949File(fills: readonly PrivateFill[], records: readonly ExportRecord[], year: number): Form8949File {
  const { settlements, skipped, warnings } = lotSettlements(records);
  const lots = buildLots(fills, settlements);
  const { rows, leftOut } = form8949Rows(lots.closed, year);
  const t = table(rows);
  // The other things the lots couldn't square, counted as the year's figures count them (records-year.ts).
  const problems = lots.problems.length + skipped.length + warnings.length;
  return { year, rows: rows.length, leftOut: leftOut.length, problems, csv: csvOf(t), sheet: sheetOf(t, year) };
}
