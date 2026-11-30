/**
 * A tax year's figures for the Records section (Kenning's decision 65; docs/ledger.md, "As built (the year's figures, the records phase's step 3)"): the year's Form 8949
 * totals from the lots, the lots still open at the year's end, the credits and the interest as lines of their own, and every problem the
 * lots couldn't square. Pure code: nothing is read from disk or the network, nothing throws, and nothing is ever logged (the figures and
 * the problem lines name markets and IDs, which are account data).
 *
 * Money is exact dollar text from integer arithmetic only (BigInt), never a float: the lots' money is in $0.000001 and is shown with at
 * least two decimals and no further trailing zeros ("134.56", "0.012345", "-3.00"). Dates are US Eastern (America/New_York), as the rest of
 * the report's are (form-8949.ts).
 *
 * Credits (Kalshi's credit item, docs.kalshi.com/api-reference/portfolio/get-credit-history, read 2026-11-25): `status` is one of "unknown",
 * "pending", "failed", "applied"; `amount_dollars` a fixed-point dollar string of up to 6 decimals; `created_time` an ISO time. Only an
 * applied credit's amount is added (the docs don't say whether one can be negative; a negative one is added as it is). Interest is typed
 * in by the owner from Kalshi's 1099-INT and kept as a ledger record of kind `interest` (key the year); `entered_ms` is in its raw so that
 * typing an earlier amount again is still a new version (the store skips a version whose raw equals one already kept).
 */
import type { RecordsYear, RecordsYearBox } from '@improvedbroccoli/protocol';
import type { PrivateFill } from '../live/private-messages';
import { countText as exactCountText, easternDate, form8949Rows, lotSettlements, yearSummary } from './form-8949';
import { dollars, type ExportRecord } from './ledger-export';
import type { LotProblem } from './lot-types';
import { buildLots } from './lots';
import type { LedgerRecordInput } from './types';

const MAX_LINES = 200;
const FIRST_YEAR = 2000;

const isTime = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const money = (units: number | bigint): string => dollars(BigInt(units), 6);

/** A count in 0.01 units as the shortest exact decimal text ("3", "2.5", "0.05"); "?" when there is none or it isn't a whole number. */
function countText(count: number | null): string {
  return count === null || !Number.isSafeInteger(count) || count < 0 ? '?' : exactCountText(count);
}

/** The year of an instant in US Eastern, or null when the instant isn't usable. */
function easternYear(ms: number): number | null {
  const d = easternDate(ms);
  return d === null ? null : Number(d.slice(0, 4));
}

/** The current year in US Eastern at `nowMs` (the machine's clock when `nowMs` is no usable time). */
function currentYear(nowMs: number): number {
  return (isTime(nowMs) ? easternYear(nowMs) : null) ?? new Date().getUTCFullYear();
}

function zeroBox(): RecordsYearBox {
  return { lots: 0, proceeds: money(0), cost: money(0), gain: money(0) };
}

/** A dollar string (`^-?\d{1,12}(\.\d{1,6})?$`) in $0.000001, exactly; null when it isn't one. */
function microDollars(v: unknown): bigint | null {
  if (typeof v !== 'string' || !/^-?\d{1,12}(\.\d{1,6})?$/.test(v)) return null;
  const [whole = '', frac = ''] = v.replace('-', '').split('.');
  const units = BigInt(whole + frac.padEnd(6, '0'));
  return v.startsWith('-') ? -units : units;
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A credit record's time: its own, else its JSON's `created_time`; null when it has neither. */
function creditMs(r: ExportRecord, o: Record<string, unknown> | null): number | null {
  if (isTime(r.tsMs)) return r.tsMs;
  const t = o && typeof o.created_time === 'string' ? Date.parse(o.created_time) : NaN;
  return Number.isFinite(t) && t >= 0 ? t : null;
}

interface Credit {
  ms: number | null;
  o: Record<string, unknown> | null;
}

function parseCredits(records: readonly ExportRecord[]): Credit[] {
  const credits: Credit[] = [];
  for (const r of records) {
    if (r.kind !== 'credit') continue;
    const o = parseObject(r.json);
    credits.push({ ms: creditMs(r, o), o });
  }
  return credits;
}

function creditsOf(credits: readonly Credit[], year: number, through?: string): { total: bigint; applied: number; notApplied: number; unreadable: number } {
  let total = 0n;
  let applied = 0;
  let notApplied = 0;
  let unreadable = 0;
  for (const c of credits) {
    if (c.ms !== null && easternYear(c.ms) !== year) continue;
    if (through !== undefined && c.ms !== null) {
      const date = easternDate(c.ms);
      if (date === null || date > through) continue;
    }
    const status = c.o?.status;
    if (c.ms === null || c.o === null || typeof status !== 'string') {
      unreadable += 1;
    } else if (status === 'applied') {
      const amount = microDollars(c.o.amount_dollars);
      if (amount === null) {
        unreadable += 1;
      } else {
        total += amount;
        applied += 1;
      }
    } else {
      notApplied += 1;
    }
  }
  return { total, applied, notApplied, unreadable };
}

/**
 * Kalshi's credit history in a tax year (by each credit's time, US Eastern; one with no usable time counts in every year): the applied
 * credits' total in $0.000001 and how many; the others (pending, failed, unknown) counted, never added; and the credit records that
 * couldn't be read. Shared by the year's figures and the check against Kalshi's file. `through` (yyyy-mm-dd, US Eastern) is the last day
 * counted: later credits are left out (one with no usable time is still counted as unreadable).
 */
export function yearCredits(records: readonly ExportRecord[], year: number, through?: string): { total: bigint; applied: number; notApplied: number; unreadable: number } {
  return creditsOf(parseCredits(records), year, through);
}

function lotProblemLine(p: LotProblem): string {
  const where = (sub: number): string => `(subaccount ${sub})`;
  switch (p.kind) {
    case 'settlement-count':
      return `${p.ticker} ${where(p.subaccount)}: Kalshi settled YES ${countText(p.kalshiYes)} · NO ${countText(p.kalshiNo)}, the lots held YES ${countText(p.lotsYes)} · NO ${countText(p.lotsNo)} (settlement ${p.settlementId}).`;
    case 'unreadable-fill':
      return `${p.ticker} ${where(p.subaccount)}: fill ${p.tradeId} couldn't be read and is left out of the lots.`;
    case 'duplicate-fill':
      return `${p.ticker} ${where(p.subaccount)}: fill ${p.tradeId} appears twice; it's counted once.`;
    case 'unreadable-settlement':
      return `${p.ticker ?? 'A market'}: settlement record ${p.settlementId ?? 'without an id'} couldn't be read in full.`;
    case 'settlement-differs':
      return `${p.ticker} (${p.subaccount === null ? 'every subaccount' : `subaccount ${p.subaccount}`}): Kalshi's records of its settlement disagree (${p.settlementId}).`;
    case 'open-after-settlement':
      return `${p.ticker} ${where(p.subaccount)}: lots are still open after the market settled (${p.settlementId}).`;
    default:
      return "A lot couldn't be squared.";
  }
}

function figures(fills: readonly PrivateFill[], records: readonly ExportRecord[], year: number, nowMs: number): RecordsYear {
  const end = `${String(year).padStart(4, '0')}-12-31`;
  const { settlements, skipped, warnings } = lotSettlements(records);
  const lots = buildLots(fills, settlements);
  const { rows, leftOut } = form8949Rows(lots.closed, year);
  const sum = yearSummary(rows);

  // Lots opened by the year's end and not closed by then, counted once each (a lot closed in parts gives several parts).
  const openKeys = new Set<string>();
  const key = (l: { subaccount: number; ticker: string; side: string; openTradeId: string }): string => JSON.stringify([l.subaccount, l.ticker, l.side, l.openTradeId]);
  for (const l of lots.open) {
    const acquired = easternDate(l.openedMs);
    if (acquired !== null && acquired <= end) openKeys.add(key(l));
  }
  for (const l of lots.closed) {
    const acquired = easternDate(l.openedMs);
    const sold = easternDate(l.closedMs);
    if (acquired !== null && sold !== null && acquired <= end && sold > end) openKeys.add(key(l));
  }

  // Credits.
  const credits = parseCredits(records);
  const { total: creditTotal, applied, notApplied, unreadable } = creditsOf(credits, year);

  // Interest: the latest version typed in for the year. The store's `exportSource` already gives one version per kind and key (the latest
  // received); the choice by `entered_ms` below only matters if several are passed.
  let interest: RecordsYear['interest'] = null;
  let interestProblem = false;
  let best: { r: ExportRecord; o: Record<string, unknown> | null; entered: number } | null = null;
  for (const r of records) {
    if (r.kind !== 'interest' || r.key !== String(year)) continue;
    const o = parseObject(r.json);
    const entered = o && isTime(o.entered_ms) ? o.entered_ms : isTime(r.tsMs) ? r.tsMs : -1;
    if (best === null || entered > best.entered) best = { r, o, entered };
  }
  if (best !== null) {
    const amount = best.o?.amount_dollars;
    if (amount === null) {
      interest = null;
    } else if (typeof amount === 'string' && /^\d{1,9}(\.\d{1,2})?$/.test(amount) && best.entered >= 0) {
      const [whole = '', frac = ''] = amount.split('.');
      interest = { amount: `${BigInt(whole).toString()}.${frac.padEnd(2, '0')}`, enteredMs: best.entered }; // "007" is 7.00
    } else {
      interestProblem = true;
    }
  }

  // The years with a fill, a closed lot (a lot settled in a year with no fill of its own) or a credit, and the current one.
  const now = currentYear(nowMs);
  const found = new Set<number>([now]);
  for (const f of fills) {
    const y = easternYear(f.tsMs);
    if (y !== null) found.add(y);
  }
  for (const l of lots.closed) {
    const y = easternYear(l.closedMs);
    if (y !== null) found.add(y);
  }
  for (const c of credits) {
    const y = c.ms === null ? null : easternYear(c.ms);
    if (y !== null) found.add(y);
  }
  const years = [...found].filter((y) => y >= FIRST_YEAR && y <= now).sort((a, b) => b - a);

  const problemLines: string[] = [];
  for (const { lot, reason } of leftOut) {
    problemLines.push(`${countText(lot.count)} ${lot.ticker} ${String(lot.side).toUpperCase()} opened by fill ${lot.openTradeId} is left out of the ${year} report: ${reason}.`);
  }
  for (const p of lots.problems) problemLines.push(lotProblemLine(p));
  for (const s of skipped) problemLines.push(`A settlement record couldn't be read and is left out: ${s}.`);
  for (const w of warnings) problemLines.push(`Settlement record ${w}.`);
  if (interestProblem) problemLines.push(`The interest typed in for ${year} couldn't be read; type it in again.`);

  const box = (b: 'C' | 'F'): RecordsYearBox => ({ lots: sum.byBox[b].rows, proceeds: money(sum.byBox[b].proceeds), cost: money(sum.byBox[b].cost), gain: money(sum.byBox[b].gain) });
  return {
    year,
    years,
    lots: sum.rows,
    proceeds: money(sum.proceeds),
    cost: money(sum.cost),
    gain: money(sum.gain),
    gainWithoutFees: money(sum.gainWithoutFees),
    fees: money(sum.fees),
    byBox: { C: box('C'), F: box('F') },
    openLots: openKeys.size,
    credits: { total: money(creditTotal), applied, notApplied, unreadable },
    interest,
    problems: { count: problemLines.length, lines: problemLines.slice(0, MAX_LINES) },
  };
}

/**
 * A tax year's figures from the ledger's fills and records (what `LedgerStore.exportSource()` returns). `year` null is the current year in
 * US Eastern at `nowMs`. Never throws: on an unexpected error the figures are zero with the one problem line "The year's figures couldn't
 * be worked out."
 */
export function recordsYear(fills: readonly PrivateFill[], records: readonly ExportRecord[], year: number | null, nowMs: number): RecordsYear {
  const now = currentYear(nowMs);
  const y = typeof year === 'number' && Number.isSafeInteger(year) && year >= 1 && year <= 9999 ? year : now;
  try {
    return figures(fills, records, y, nowMs);
  } catch {
    return {
      year: y,
      years: y < now && y >= FIRST_YEAR ? [now, y] : [now],
      lots: 0,
      proceeds: money(0),
      cost: money(0),
      gain: money(0),
      gainWithoutFees: money(0),
      fees: money(0),
      byBox: { C: zeroBox(), F: zeroBox() },
      openLots: 0,
      credits: { total: money(0), applied: 0, notApplied: 0, unreadable: 0 },
      interest: null,
      problems: { count: 1, lines: ["The year's figures couldn't be worked out."] },
    };
  }
}

/**
 * The ledger record for the interest the owner typed in for a year (`amount` null: none). `entered_ms` is in the raw so that typing an
 * earlier amount again is still a new version: the store's `addRecord` skips a version whose raw equals one already kept.
 */
export function interestRecord(year: number, amount: string | null, nowMs: number): LedgerRecordInput {
  return { kind: 'interest', key: String(year), receivedAtMs: nowMs, recordTimeMs: nowMs, raw: JSON.stringify({ year, amount_dollars: amount, entered_ms: nowMs }) };
}
