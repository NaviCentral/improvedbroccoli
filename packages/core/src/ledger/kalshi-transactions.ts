/**
 * The reader for Kalshi's yearly transactions CSV (Kenning's decision 65; docs/ledger.md, "As built (the check against Kalshi's file, the records phase's step 4)"; docs/ledger.md,
 * "Reconciliation against Kalshi's statement"). Pure code: the text is handed in, nothing is read from disk or the network, nothing throws
 * and nothing is ever logged (the file is account data; a reason may quote a short bad value, shown in the page only).
 *
 * One row of the file is one closed lot, already matched first in, first out by Kalshi. Money and prices are read exactly to $0.00000001 as
 * BigInt, counts to 0.01 contract, times to Unix ms (a time with no offset is refused: it would be ambiguous). A row that can't be read is
 * returned in `unreadable` with one reason, in plain words with no trailing full stop; the file as a whole is refused only when it's empty,
 * far too long, or lacks a column.
 */

/** One of Kalshi's rows: one closed lot. Money and prices in $0.00000001 (BigInt), the count in 0.01 contract. */
export interface KalshiLotRow {
  /** The row's line in the file, 1-based (the header is line 1). */
  line: number;
  subtrader: string;
  ticker: string;
  side: 'yes' | 'no';
  count: number;
  entry: bigint;
  exit: bigint;
  openFee: bigint;
  closeFee: bigint;
  pnlWithoutFees: bigint;
  pnlWithFees: bigint;
  openedMs: number;
  closedMs: number;
}

export type KalshiFileRead =
  | { ok: true; rows: KalshiLotRow[]; unreadable: { line: number; reason: string }[] }
  | { ok: false; reason: string };

const MAX_DATA_RECORDS = 200_000;
/** The repo's ticker rule, as packages/protocol/src/validate.ts checks one. */
const TICKER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const COLUMNS = [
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
] as const;

interface CsvRecord {
  line: number;
  fields: string[];
}

/** RFC 4180 records (blank ones dropped), each with the physical line it starts on; `null` when there are too many data records, `'open'` when a quoted value is still open at the end. */
function parseCsv(text: string, maxDataRecords: number): CsvRecord[] | null | 'open' {
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  const endRecord = (): boolean => {
    fields.push(field);
    if (fields.some((f) => f.trim() !== '')) {
      records.push({ line: recordLine, fields });
      if (records.length > maxDataRecords + 1) return false;
    }
    fields = [];
    field = '';
    recordLine = line;
    return true;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else {
        field += c;
        if (c === '\n') line++;
      }
    } else if (c === '"' && field.trim() === '') {
      inQuotes = true;
      field = '';
    } else if (c === ',') {
      fields.push(field);
      field = '';
    } else if (c === '\n') {
      if (field.endsWith('\r')) field = field.slice(0, -1);
      line++;
      if (!endRecord()) return null;
    } else field += c;
  }
  if (inQuotes) return 'open';
  if (field !== '' || fields.length > 0) {
    if (!endRecord()) return null;
  }
  return records;
}

const cut = (v: string, n: number): string => (v.length > n ? v.slice(0, n) : v);

/** A dollar figure in $0.00000001, or null. */
function dollars(v: string): bigint | null {
  if (!/^-?\d{1,12}(\.\d{1,8})?$/.test(v)) return null;
  const neg = v.startsWith('-');
  const [whole, frac = ''] = (neg ? v.slice(1) : v).split('.');
  const n = BigInt(whole + frac.padEnd(8, '0'));
  return neg ? -n : n;
}

/** A count in 0.01 contract, or a reason. */
function count(v: string): number | string {
  if (!/^\d{1,12}(\.\d{1,8})?$/.test(v)) return `the count "${cut(v, 30)}" can't be read`;
  const [whole, frac = ''] = v.split('.');
  const padded = frac.padEnd(2, '0');
  if (/[^0]/.test(padded.slice(2))) return `the count "${cut(v, 30)}" is finer than 0.01`;
  const units = Number(whole) * 100 + Number(padded.slice(0, 2));
  if (!Number.isSafeInteger(units)) return `the count "${cut(v, 30)}" can't be read`;
  return units === 0 ? 'the count is zero' : units;
}

const TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})$/;

/** A time with an offset, in Unix ms (a fraction past milliseconds cut), or null. */
function timeMs(v: string): number | null {
  const m = TIME.exec(v);
  if (!m) return null;
  const [year = 0, mon = 0, day = 0, hour = 0, min = 0, sec = 0] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  const zone = m[8] ?? '';
  const d = new Date(0);
  d.setUTCFullYear(year, mon - 1, day);
  d.setUTCHours(hour, min, sec, 0);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== mon - 1 || d.getUTCDate() !== day) return null;
  if (hour > 23 || min > 59 || sec > 59) return null;
  let offsetMin = 0;
  if (zone !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    const oh = Number(digits.slice(0, 2));
    const om = Number(digits.slice(2));
    if (oh > 23 || om > 59) return null;
    offsetMin = (zone.startsWith('-') ? -1 : 1) * (oh * 60 + om);
  }
  const ms = d.getTime() + Number((m[7] ?? '').padEnd(3, '0').slice(0, 3)) - offsetMin * 60_000;
  return Number.isSafeInteger(ms) ? ms : null;
}

/** One record as a row, or the reason it can't be. */
function readRecord(rec: CsvRecord, index: Record<string, number>, width: number): KalshiLotRow | string {
  if (rec.fields.length !== width) return `it has ${rec.fields.length} ${rec.fields.length === 1 ? 'field' : 'fields'}; the header has ${width}`;
  const v = (name: (typeof COLUMNS)[number]): string => (rec.fields[index[name] ?? -1] ?? '').trim();
  const type = v('type');
  if (type.toLowerCase() !== 'trade') return `its type is "${cut(type, 30)}", not trade, so it isn't compared`;
  const subtrader = v('subtrader_id');
  if (subtrader.length > 100) return 'the subtrader_id is longer than 100 characters';
  const n = count(v('quantity_fp'));
  if (typeof n === 'string') return n;
  const ticker = v('market_ticker');
  if (!TICKER.test(ticker)) return `the market_ticker "${cut(ticker, 30)}" can't be read`;
  const side = v('side').toLowerCase();
  if (side !== 'yes' && side !== 'no') return `the side "${cut(v('side'), 30)}" can't be read`;
  const money: bigint[] = [];
  for (const [name, min, max] of [
    ['entry_price_dollars', 0n, 100_000_000n],
    ['exit_price_dollars', 0n, 100_000_000n],
    ['open_fees_dollars', 0n, null],
    ['close_fees_dollars', 0n, null],
    ['realized_pnl_without_fees_dollars', null, null],
    ['realized_pnl_with_fees_dollars', null, null],
  ] as const) {
    const x = dollars(v(name));
    if (x === null || (min !== null && x < min) || (max !== null && x > max)) return `the ${name} "${cut(v(name), 30)}" can't be read`;
    money.push(x);
  }
  const times: number[] = [];
  for (const name of ['close_timestamp', 'open_timestamp'] as const) {
    const t = timeMs(v(name));
    if (t === null) return `the ${name} "${cut(v(name), 30)}" can't be read`;
    times.push(t);
  }
  return {
    line: rec.line,
    subtrader,
    ticker,
    side,
    count: n,
    entry: money[0] ?? 0n,
    exit: money[1] ?? 0n,
    openFee: money[2] ?? 0n,
    closeFee: money[3] ?? 0n,
    pnlWithoutFees: money[4] ?? 0n,
    pnlWithFees: money[5] ?? 0n,
    closedMs: times[0] ?? 0,
    openedMs: times[1] ?? 0,
  };
}

/** Reads Kalshi's transactions CSV. Never throws, never logs. */
export function readKalshiTransactions(text: string): KalshiFileRead {
  try {
    const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    if (body.trim() === '') return { ok: false, reason: 'The file is empty.' };
    const records = parseCsv(body, MAX_DATA_RECORDS);
    if (records === 'open') return { ok: false, reason: 'The file ends inside a quoted value; it may be cut short.' };
    if (records === null) return { ok: false, reason: "The file has more than 200,000 rows; Kalshi's yearly file is far smaller." };
    if (records.length === 0) return { ok: false, reason: 'The file is empty.' };
    const header = (records[0]?.fields ?? []).map((f) => f.trim().toLowerCase());
    const index: Record<string, number> = {};
    for (const name of COLUMNS) {
      const at = header.indexOf(name);
      if (at < 0) return { ok: false, reason: `This isn't Kalshi's transactions file: it has no ${name} column.` };
      index[name] = at;
    }
    const rows: KalshiLotRow[] = [];
    const unreadable: { line: number; reason: string }[] = [];
    for (const rec of records.slice(1)) {
      const r = readRecord(rec, index, header.length);
      if (typeof r === 'string') unreadable.push({ line: rec.line, reason: r });
      else rows.push(r);
    }
    return { ok: true, rows, unreadable };
  } catch {
    return { ok: false, reason: "The file couldn't be read." };
  }
}
