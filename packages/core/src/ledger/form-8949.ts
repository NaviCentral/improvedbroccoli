/**
 * The tax report's rows and summary (Kenning's decision 65; docs/ledger.md, "As built (the lots, the records phase's step 1)" and "As built (the year's figures, the records phase's step 3)"; docs/ledger.md, "The yearly
 * summary and CSV export"). Pure code: nothing is read from disk or the network, nothing throws, and nothing is ever logged (the rows are
 * account data). Integers only, never a float. The `skipped` and `warnings`
 * entries and the lots in `leftOut` name a record's key or a lot (account data): shown in the page only, never logged.
 *
 *  - `lotSettlements` reads the lots' settlements out of the ledger's settlement records (as ledger-export.ts reads them).
 *  - `form8949Rows` turns the closed lots whose sold date falls in a tax year into Form 8949 rows.
 *  - `yearSummary` totals a year's rows, in all and by box.
 *
 * Units (docs/ledger.md, "Units"): prices in $0.0001, counts in 0.01 contract, money in $0.000001. A lot's proceeds and cost are count times
 * price, 0.01 x $0.0001 = $0.000001: an integer product, no rounding. A lot whose product isn't a safe integer is not a row; it is reported in `leftOut`.
 *
 * Dates are US Eastern (America/New_York), as Kalshi's statement and transactions file date them; the ledger holds exact UTC instants. A
 * lot belongs to the tax year its sold date (Eastern) is in. Box C is short term and box F long term (no 1099-B is issued); a lot is long
 * term when held more than one year, i.e. sold after the anniversary of the day it was acquired (an acquisition on 29 February has 28
 * February as its anniversary in a year without one).
 *
 * A data report for the owner and their tax preparer, not tax advice (KaDesk's decision 22 point 6). Credits and interest are separate
 * lines (Kenning's decision 65 point 4) and aren't here.
 */
import type { ExportRecord } from './ledger-export';
import type { ClosedLot, LotSettlement } from './lot-types';

type Obj = Record<string, unknown>;

class Unreadable extends Error {}
const fail = (reason: string): never => {
  throw new Unreadable(reason);
};

/** 0.01 units from an `_fp` count string ("3.00", "2.5", "10"), exactly: more than two decimals only if the rest are zeros. */
function countUnits(v: unknown, field: string): number {
  if (typeof v !== 'string' || !/^\d{1,12}(\.\d{1,12})?$/.test(v)) return fail(`${field} unreadable`);
  const [whole, frac = ''] = v.split('.');
  const padded = frac.padEnd(2, '0');
  if (/[^0]/.test(padded.slice(2))) return fail(`${field} finer than 0.01`);
  const units = Number(whole) * 100 + Number(padded.slice(0, 2));
  return Number.isSafeInteger(units) ? units : fail(`${field} out of range`);
}

/** The record's time: its own (Unix ms), else its JSON's `settled_time`, `created_ts` or `created_time`. */
function settledMs(tsMs: number | null, o: Obj): number {
  if (typeof tsMs === 'number' && Number.isSafeInteger(tsMs) && tsMs >= 0) return tsMs;
  const s = o.created_ts;
  if (typeof s === 'number' && Number.isSafeInteger(s) && s >= 0) return s * 1000;
  for (const k of ['settled_time', 'created_time']) {
    const t = typeof o[k] === 'string' ? Date.parse(o[k] as string) : NaN;
    if (Number.isFinite(t) && t >= 0) return t;
  }
  return fail('no time');
}

/**
 * What one YES contract paid, in $0.0001. Kalshi's Get Settlements (docs.kalshi.com/api-reference/portfolio/get-settlements, read
 * 2026-11-25): `market_result` is 'yes', 'no', 'scalar' ("settled at a specific value") or ''; `value` is an optional integer, "Payout of a
 * single yes contract in cents". So a scalar market's yes payout is `value` x 100 in $0.0001. Unverified: that `value` is present on a
 * scalar result in every case (a scalar record without it is left out), and whether `value` is also given for yes and no results (it isn't
 * used for them).
 */
function yesPayout(o: Obj): number {
  switch (o.market_result) {
    case 'yes':
      return 10_000;
    case 'no':
      return 0;
    case 'scalar': {
      const v = o.value;
      const cents = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,3}$/.test(v) ? Number(v) : NaN;
      if (!Number.isSafeInteger(cents) || cents < 0 || cents > 100) return fail('scalar value unreadable');
      return cents * 100;
    }
    default:
      return fail('result is not yes, no or scalar');
  }
}

/**
 * A `market-result` record read as a settlement (the records backfill's summary of a market: `{ ticker, status, result, yes_payout,
 * settled_ms }`): no subaccount (a market's result holds for every account), the counts unknown (null), the payout an integer 0 to 10000 in
 * $0.0001, the time the record's own, else `settled_ms`, and the id the record's key prefixed `market-result|`.
 */
function marketResultSettlement(r: ExportRecord, o: Obj): LotSettlement {
  const ticker = o.ticker;
  if (typeof ticker !== 'string' || ticker.length === 0 || ticker.length > 200) return fail('no market');
  const payout = o.yes_payout;
  if (typeof payout !== 'number' || !Number.isSafeInteger(payout) || payout < 0 || payout > 10_000) return fail('payout unreadable');
  let ms: number;
  if (typeof r.tsMs === 'number' && Number.isSafeInteger(r.tsMs) && r.tsMs >= 0) ms = r.tsMs;
  else if (typeof o.settled_ms === 'number' && Number.isSafeInteger(o.settled_ms) && o.settled_ms >= 0) ms = o.settled_ms;
  else return fail('no time');
  return { ticker, subaccount: null, settledMs: ms, yesPayout: payout, yesCount: null, noCount: null, id: `market-result|${r.key}` };
}

/**
 * The lots' settlements from the ledger's settlement records (kind 'settlement') and the backfill's market results (kind 'market-result',
 * read as `marketResultSettlement` does), one per record; a market with both gives both (the lots compare them). A record that can't be read is left out
 * and named in `skipped` (its key and the reason). A record whose optional `yes_count_fp` or `no_count_fp` can't be read (not a number, or
 * finer than 0.01) is kept with that count null (the payout and the lots stay right; only the count check is skipped) and named in
 * `warnings`. Other kinds are ignored. `skipped` and `warnings` entries name a record's key (account data): shown in the page only, never
 * logged.
 */
export function lotSettlements(records: readonly ExportRecord[]): { settlements: LotSettlement[]; skipped: string[]; warnings: string[] } {
  const settlements: LotSettlement[] = [];
  const skipped: string[] = [];
  const warnings: string[] = [];
  for (const r of records) {
    try {
      if (r.kind !== 'settlement' && r.kind !== 'market-result') continue;
      try {
        const parsed: unknown = JSON.parse(r.json);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return fail('not an object');
        const o = parsed as Obj;
        if (r.kind === 'market-result') {
          settlements.push(marketResultSettlement(r, o));
          if (o.settled_ms_from === 'close') warnings.push(`${r.key}: dated from the market's close; Kalshi gave no settlement time`);
          continue;
        }
        const ticker = o.ticker;
        if (typeof ticker !== 'string' || ticker.length === 0 || ticker.length > 200) return fail('no market');
        const sub = r.subaccount;
        if (sub !== null && !(typeof sub === 'number' && Number.isSafeInteger(sub) && sub >= 0)) return fail('subaccount unreadable');
        const payout = yesPayout(o);
        const own: string[] = []; // this record's warnings, kept only if the record is
        const optionalCount = (v: unknown, field: string): number | null => {
          if (v === undefined || v === null) return null;
          try {
            return countUnits(v, field);
          } catch (e) {
            if (!(e instanceof Unreadable)) throw e;
            own.push(`${r.key}: ${e.message}, count check skipped`);
            return null;
          }
        };
        const yes = optionalCount(o.yes_count_fp, 'yes count');
        const no = optionalCount(o.no_count_fp, 'no count');
        settlements.push({ ticker, subaccount: sub, settledMs: settledMs(r.tsMs, o), yesPayout: payout, yesCount: yes, noCount: no, id: r.key });
        warnings.push(...own);
      } catch (e) {
        skipped.push(`${r.key}: ${e instanceof Unreadable ? e.message : 'could not be read'}`);
      }
    } catch {
      /* never throws */
    }
  }
  return { settlements, skipped, warnings };
}

export interface Form8949Row {
  /** "3 KXHIGHNY-26NOV25-B45.5 YES": the count (as exact decimal text), the market and the side. */
  description: string;
  /** yyyy-mm-dd, US Eastern (America/New_York). */
  acquired: string;
  sold: string;
  /** $0.000001: count × exit price, less the close fee. */
  proceeds: number;
  /** $0.000001: count × entry price, plus the open fee. */
  cost: number;
  /** proceeds − cost. */
  gain: number;
  /** 'C' short term, 'F' long term (held more than one year: sold after the acquisition date's anniversary); no 1099-B is issued. */
  box: 'C' | 'F';
  subaccount: number;
  ticker: string;
  side: 'yes' | 'no';
  /** 0.01 units. */
  count: number;
  closedBy: 'fill' | 'settlement';
  openTradeId: string;
  closeId: string;
  /** $0.000001: the open and close fees in `cost` and `proceeds` (for the summary's figures before fees). */
  openFee: number;
  closeFee: number;
}

const EASTERN = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });

/** yyyy-mm-dd of an instant in US Eastern, or null when the instant isn't usable. */
export function easternDate(ms: number): string | null {
  if (!Number.isSafeInteger(ms) || ms < 0) return null;
  try {
    const p: Record<string, string> = {};
    for (const part of EASTERN.formatToParts(new Date(ms))) p[part.type] = part.value;
    return p.year && p.month && p.day ? `${p.year}-${p.month}-${p.day}` : null;
  } catch {
    return null;
  }
}

/** The anniversary of a yyyy-mm-dd a year on (29 February becomes 28 February), compared as text with a sold date. */
function anniversary(date: string): string {
  const year = Number(date.slice(0, 4)) + 1;
  const md = date.slice(5);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return `${String(year).padStart(4, '0')}-${md === '02-29' && !leap ? '02-28' : md}`;
}

/** A count in 0.01 units as the shortest exact decimal text ("3", "2.5", "0.05"). */
export function countText(count: number): string {
  const whole = Math.floor(count / 100);
  const frac = String(count % 100).padStart(2, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A lot's row, or the plain reason it can't be one. */
function rowOf(l: ClosedLot, sold: string): { row: Form8949Row } | { reason: string } {
  const acquired = easternDate(l.openedMs);
  if (acquired === null) return { reason: 'acquired time unreadable' };
  const fields: [string, number][] = [
    ['count', l.count],
    ['entry price', l.entryPrice],
    ['exit price', l.exitPrice],
    ['open fee', l.openFee],
    ['close fee', l.closeFee],
  ];
  for (const [name, n] of fields) if (!Number.isSafeInteger(n) || n < 0) return { reason: `${name} is negative or not a whole number` };
  if (l.count === 0) return { reason: 'count is zero' };
  const gross = l.count * l.exitPrice;
  const basis = l.count * l.entryPrice;
  const proceeds = gross - l.closeFee;
  const cost = basis + l.openFee;
  const gain = proceeds - cost;
  for (const n of [gross, basis, proceeds, cost, gain]) if (!Number.isSafeInteger(n)) return { reason: 'a product or the gain is past a safe integer' };
  return {
    row: {
      description: `${countText(l.count)} ${l.ticker} ${l.side.toUpperCase()}`,
      acquired,
      sold,
      proceeds,
      cost,
      gain,
      box: sold > anniversary(acquired) ? 'F' : 'C',
      subaccount: l.subaccount,
      ticker: l.ticker,
      side: l.side,
      count: l.count,
      closedBy: l.closedBy,
      openTradeId: l.openTradeId,
      closeId: l.closeId,
      openFee: l.openFee,
      closeFee: l.closeFee,
    },
  };
}

/**
 * The closed lots whose sold date (US Eastern) falls in `year`, as rows ordered by date sold, then date acquired (then ticker, side, open
 * trade). Nothing is left out silently: every lot in the year that can't be a row (an unusable time, a negative or fractional number, a zero
 * count, a product or gain past a safe integer) is in `leftOut` with a plain reason. A lot whose sold date can't be read can't be placed in
 * a year, so it is in `leftOut` for every year asked. `leftOut` follows the input's order. Lots are account data: never logged.
 */
export function form8949Rows(closed: readonly ClosedLot[], year: number): { rows: Form8949Row[]; leftOut: { lot: ClosedLot; reason: string }[] } {
  const rows: Form8949Row[] = [];
  const leftOut: { lot: ClosedLot; reason: string }[] = [];
  try {
    const prefix = `${String(year).padStart(4, '0')}-`;
    for (const l of closed) {
      try {
        const sold = easternDate(l.closedMs);
        if (sold === null) {
          leftOut.push({ lot: l, reason: 'sold time unreadable, so it belongs to no year' });
          continue;
        }
        if (!sold.startsWith(prefix)) continue;
        const r = rowOf(l, sold);
        if ('row' in r) rows.push(r.row);
        else leftOut.push({ lot: l, reason: r.reason });
      } catch {
        leftOut.push({ lot: l, reason: 'could not be read' });
      }
    }
    rows.sort(
      (a, b) =>
        cmp(a.sold, b.sold) || cmp(a.acquired, b.acquired) || cmp(a.ticker, b.ticker) || cmp(a.side, b.side) || cmp(a.openTradeId, b.openTradeId) || cmp(a.closeId, b.closeId),
    );
  } catch {
    /* never throws */
  }
  return { rows, leftOut };
}

export interface YearSummary {
  /** The number of rows (a lot closed in parts is several rows). */
  rows: number;
  proceeds: number;
  cost: number;
  gain: number;
  /** The gain before fees: gain plus every open and close fee in the rows. */
  gainWithoutFees: number;
  fees: number;
  /** `rows` as above, by box. */
  byBox: Record<'C' | 'F', { rows: number; proceeds: number; cost: number; gain: number }>;
}

/** A year's totals, in all and by box. Money in $0.000001. */
export function yearSummary(rows: readonly Form8949Row[]): YearSummary {
  const s: YearSummary = {
    rows: 0,
    proceeds: 0,
    cost: 0,
    gain: 0,
    gainWithoutFees: 0,
    fees: 0,
    byBox: { C: { rows: 0, proceeds: 0, cost: 0, gain: 0 }, F: { rows: 0, proceeds: 0, cost: 0, gain: 0 } },
  };
  for (const r of rows) {
    const fees = r.openFee + r.closeFee;
    s.rows += 1;
    s.proceeds += r.proceeds;
    s.cost += r.cost;
    s.gain += r.gain;
    s.fees += fees;
    s.gainWithoutFees += r.gain + fees;
    const b = s.byBox[r.box];
    b.rows += 1;
    b.proceeds += r.proceeds;
    b.cost += r.cost;
    b.gain += r.gain;
  }
  return s;
}
