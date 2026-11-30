/**
 * The ledger export's rows (Kenning's decision 66): every fill and every account record of the kinds the export lists, as flat rows of exact
 * decimal text, oldest first. Pure code: nothing is read from disk or the network, and nothing is ever logged (the rows are account data).
 *
 * Units (money.ts): a fill's price is in $0.0001, its count in 0.01 contract and its fee in $0.000001; all are turned to text with integer
 * arithmetic only (BigInt), never a float. A fill's `price` is in the traded side's own terms (a NO fill's price is $1 minus the YES price) and
 * its `amount` is count times price, exact to $0.000001. Dollar text keeps at least two decimals and trims further trailing zeros ("0.56",
 * "0.012345", "0.00"); counts are as short as they can be ("3", "2.5", "0.05").
 *
 * Buy or sell: Kalshi's `outcome_side` and `book_side` are the direction a fill moved the position, not the contract traded (docs.kalshi.com,
 * getting_started/order_direction: buy YES and sell NO are both "yes"; buy NO and sell YES are both "no"), so they can't tell a buy from a
 * sale. Only the fill's legacy `action` does (the feed carries it, a REST copy doesn't; the store resolves it from a kept copy that carries
 * it): "buy" is a buy, "sell", "sell_partial" and "sell_to_close" are sales. The sale rule (as owner-fills.ts reads it): a BUY trades
 * `outcomeSide`; a SALE trades the opposite side, priced in that side's own terms (a YES sale at the YES price, a NO sale at $1 minus the
 * YES price), its amount count times that price. A fill still without an action has Action null, Side and Price as Kalshi's direction
 * (`outcomeSide`, its own-terms price), and the note "buy or sale not recorded; moved the position toward YES" (or NO).
 *
 * Records (account-records.ts keeps each as received, its JSON; field names from Kalshi's OpenAPI, read 2026-11-25):
 *  - settlement: `ticker` market, `market_result` result, `revenue` (an integer in CENTS) amount, the record's subaccount; `yes_count_fp`,
 *    `no_count_fp` and `fee_cost` (dollars: the trade fees already paid on the position, not a fee charged by the settlement) note
 *    ("YES 3 · NO 0 · trade fees already paid 0.34", a missing part dropped); Fee stays null; its time is the settled time.
 *  - deposit and withdrawal: `amount_cents` amount, `fee_cents` fee, `type` and `status` note ("ach · applied"), so a deposit that is
 *    still pending or failed can be told from one that landed.
 *  - credit: `amount_dollars` amount, `type` and `status` note.
 *  - subaccount-transfer: `amount_cents` amount, `from_subaccount` and `to_subaccount` note ("from subaccount 0 to 1").
 *  - internal-transfer: `amount` (dollars) amount, `source` and `destination` with their shards, and `status`, note
 *    ("from event_contract 0 to margined 2 · complete").
 *  - any other kind (the year-end values) is left out.
 * A field Kalshi didn't give is null. A field that is there but can't be read exactly makes the record "unreadable": its row keeps its kind,
 * its time and its id, with a note saying so, and nothing else. A record with no time of its own, and none in its JSON, is dated 0.
 */
import type { LedgerExportKind, LedgerExportRow } from '@improvedbroccoli/protocol';
import type { PrivateFill } from '../live/private-messages';

/** One of Kalshi's account records as the ledger keeps it, its latest version: its kind (as the ledger's records table names it), its key, its own time (Unix ms, or null) and Kalshi's item as received (JSON text). */
export interface ExportRecord {
  kind: string;
  key: string;
  tsMs: number | null;
  /** The record's subaccount as the ledger holds it (null when it has none). */
  subaccount: number | null;
  json: string;
}

const UNREADABLE = 'could not be read';
const KINDS: readonly string[] = ['settlement', 'deposit', 'withdrawal', 'credit', 'subaccount-transfer', 'internal-transfer'];

class Unreadable extends Error {}
const fail = (): never => {
  throw new Unreadable();
};

type Obj = Record<string, unknown>;
const absent = (v: unknown): boolean => v === undefined || v === null;

/** An integer `units` at `scale` decimals as text, with at least `minDecimals` decimals and no further trailing zeros. */
function decimalText(units: bigint, scale: number, minDecimals: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  let frac = digits.slice(digits.length - scale);
  while (frac.length > minDecimals && frac.endsWith('0')) frac = frac.slice(0, -1);
  if (frac.length < minDecimals) frac = frac.padEnd(minDecimals, '0');
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

export const dollars = (units: bigint, scale: number): string => decimalText(units, scale, 2);

/** A decimal string from Kalshi ("0.3400", "3.00") made into text by the same rules, without arithmetic; refused when it isn't a plain decimal. */
function normalizeDecimal(v: unknown, minDecimals: number): string {
  if (typeof v !== 'string' || !/^-?\d{1,15}(\.\d{1,12})?$/.test(v)) return fail();
  const [whole, frac = ''] = v.replace('-', '').split('.');
  const units = BigInt((whole as string) + frac);
  return decimalText(v.startsWith('-') ? -units : units, frac.length, minDecimals);
}

/** A whole number of cents (a safe integer, or a string of digits) as dollars. */
function centsText(v: unknown): string {
  const n = typeof v === 'string' && /^-?\d{1,15}$/.test(v) ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) return fail();
  return dollars(BigInt(n), 2);
}

function optional<T>(v: unknown, read: (v: unknown) => T): T | null {
  return absent(v) ? null : read(v);
}

function str(v: unknown): string {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : fail();
}

function int(v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : fail();
}

function blank(tsMs: number, kind: LedgerExportKind, id: string): LedgerExportRow {
  return { tsMs, kind, market: null, side: null, action: null, count: null, price: null, amount: null, fee: null, liquidity: null, result: null, subaccount: null, orderId: null, id, note: null };
}

function fillRow(f: PrivateFill): LedgerExportRow {
  const row = blank(f.tsMs, 'fill', f.tradeId);
  try {
    for (const n of [f.count, f.yesPrice, f.fee, f.tsMs]) if (!Number.isSafeInteger(n) || n < 0) fail();
    if (f.yesPrice > 10_000) fail();
    const action = typeof f.action === 'string' ? (f.action === 'buy' ? 'buy' : f.action.startsWith('sell') ? 'sell' : null) : null;
    // A sale trades the side opposite to the direction Kalshi reports; a buy, and a fill whose buy or sale isn't recorded, the reported side.
    const side: 'yes' | 'no' = action === 'sell' ? (f.outcomeSide === 'yes' ? 'no' : 'yes') : f.outcomeSide;
    const own = side === 'yes' ? f.yesPrice : 10_000 - f.yesPrice;
    return {
      ...row,
      market: f.ticker,
      side,
      action,
      count: decimalText(BigInt(f.count), 2, 0),
      price: dollars(BigInt(own), 4),
      amount: dollars(BigInt(f.count) * BigInt(own), 6),
      fee: dollars(BigInt(f.fee), 6),
      liquidity: f.isTaker ? 'taker' : 'maker',
      subaccount: f.subaccount ?? 0,
      orderId: f.orderId,
      note: action === null ? `buy or sale not recorded; moved the position toward ${f.outcomeSide === 'yes' ? 'YES' : 'NO'}` : null,
    };
  } catch {
    return { ...row, note: UNREADABLE };
  }
}

/** The time in Unix ms in an item's own fields, for a record the ledger holds without a time. */
function jsonTime(o: Obj): number | null {
  const s = o.created_ts;
  if (typeof s === 'number' && Number.isSafeInteger(s) && s >= 0) return s * 1000;
  for (const k of ['settled_time', 'created_time']) {
    const t = typeof o[k] === 'string' ? Date.parse(o[k] as string) : NaN;
    if (Number.isFinite(t) && t >= 0) return t;
  }
  return null;
}

const join = (parts: (string | null)[]): string | null => {
  const kept = parts.filter((p): p is string => p !== null);
  return kept.length > 0 ? kept.join(' · ') : null;
};

function readRecord(r: ExportRecord, kind: LedgerExportKind, tsMs: number, o: Obj): LedgerExportRow {
  const row = blank(tsMs, kind, r.key);
  switch (kind) {
    case 'settlement': {
      const yes = optional(o.yes_count_fp, (v) => normalizeDecimal(v, 0));
      const no = optional(o.no_count_fp, (v) => normalizeDecimal(v, 0));
      const paid = optional(o.fee_cost, (v) => normalizeDecimal(v, 2));
      return {
        ...row,
        market: optional(o.ticker, str),
        result: optional(o.market_result, (v) => (typeof v === 'string' && v.length <= 200 ? v : fail())),
        amount: optional(o.revenue, centsText),
        subaccount: r.subaccount ?? null,
        note: join([yes === null ? null : `YES ${yes}`, no === null ? null : `NO ${no}`, paid === null ? null : `trade fees already paid ${paid}`]),
      };
    }
    case 'deposit':
    case 'withdrawal':
      return {
        ...row,
        amount: optional(o.amount_cents, centsText),
        fee: optional(o.fee_cents, centsText),
        note: join([optional(o.type, str), optional(o.status, str)]),
      };
    case 'credit':
      return { ...row, amount: optional(o.amount_dollars, (v) => normalizeDecimal(v, 2)), note: join([optional(o.type, str), optional(o.status, str)]) };
    case 'subaccount-transfer': {
      const from = optional(o.from_subaccount, int);
      const to = optional(o.to_subaccount, int);
      return {
        ...row,
        amount: optional(o.amount_cents, centsText),
        note: from === null && to === null ? null : `from subaccount ${from ?? '?'} to ${to ?? '?'}`,
      };
    }
    case 'internal-transfer': {
      const place = (name: string, shard: string): string | null => {
        const n = optional(o[name], str);
        const s = optional(o[shard], int);
        return n === null && s === null ? null : [n, s].filter((x) => x !== null).join(' ');
      };
      const from = place('source', 'source_exchange_shard');
      const to = place('destination', 'destination_exchange_shard');
      const direction = from === null && to === null ? null : `from ${from ?? '?'} to ${to ?? '?'}`;
      return { ...row, amount: optional(o.amount, (v) => normalizeDecimal(v, 2)), note: join([direction, optional(o.status, str)]) };
    }
    default:
      return fail();
  }
}

function recordRow(r: ExportRecord): LedgerExportRow | null {
  if (!KINDS.includes(r.kind)) return null;
  const kind = r.kind as LedgerExportKind;
  let o: Obj | null = null;
  try {
    const parsed: unknown = JSON.parse(r.json);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) o = parsed as Obj;
  } catch {
    /* unreadable below */
  }
  const own = typeof r.tsMs === 'number' && Number.isSafeInteger(r.tsMs) && r.tsMs >= 0 ? r.tsMs : null;
  const tsMs = own ?? (o ? jsonTime(o) : null) ?? 0;
  if (!o) return { ...blank(tsMs, kind, r.key), note: UNREADABLE };
  try {
    return readRecord(r, kind, tsMs, o);
  } catch {
    return { ...blank(tsMs, kind, r.key), note: UNREADABLE };
  }
}

/** The export's rows (Kenning's decision 66): every fill and every record of the kinds listed, oldest first (then fills before records, then by id), one row each. Never throws: a record that can't be read becomes a row with its kind, time and id and a note saying it couldn't be read. */
export function ledgerExportRows(fills: readonly PrivateFill[], records: readonly ExportRecord[]): LedgerExportRow[] {
  const rows: { row: LedgerExportRow; rank: number }[] = [];
  for (const f of fills) {
    try {
      rows.push({ row: fillRow(f), rank: 0 });
    } catch {
      /* a fill that can't even be named is skipped: the ledger's store refuses such fills on the way in */
    }
  }
  for (const r of records) {
    try {
      const row = recordRow(r);
      if (row) rows.push({ row, rank: 1 });
    } catch {
      /* never throws */
    }
  }
  rows.sort((a, b) => a.row.tsMs - b.row.tsMs || a.rank - b.rank || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0));
  return rows.map((x) => x.row);
}
