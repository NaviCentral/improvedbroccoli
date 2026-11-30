/**
 * The check of a tax year's lots against Kalshi's yearly transactions CSV (Kenning's decision 65; docs/ledger.md,
 * "As built (the check against Kalshi's file, the records phase's step 4)"; docs/ledger.md, "Reconciliation against Kalshi's statement"). Pure code: nothing is read from disk or the network, nothing throws out
 * of `checkKalshiFile`, and nothing is ever logged (the rows, lots and figures are account data; they go to the page only).
 *
 * Each of Kalshi's rows (one closed lot, already matched first in, first out by Kalshi) is paired with one of improvedbroccoli's lots of the same
 * market, side and count, in three passes: the same open and close second; the same open second; the same close second. A pair differs
 * when a price, a fee or a P&L differs by more than $0.00001, or a time differs. improvedbroccoli's lots that closed after the last day the file
 * covers (the end of the month of its latest close: Kalshi's statement is updated on the first of each month) are counted, not compared.
 *
 * Units: Kalshi's are $0.00000001 (BigInt). improvedbroccoli's prices are $0.0001 (x 10,000), its fees $0.000001 (x 100), and its P&L is count
 * (0.01 contract) x price difference ($0.0001) = $0.000001, x 100. Dates are US Eastern, as Kalshi's file and the rest of the report's are.
 */
import type { RecordsCheck, RecordsCheckLot, RecordsCheckOutcome } from '@improvedbroccoli/protocol';
import type { PrivateFill } from '../live/private-messages';
import { countText, easternDate, lotSettlements } from './form-8949';
import { dollars, type ExportRecord } from './ledger-export';
import { type KalshiLotRow, readKalshiTransactions } from './kalshi-transactions';
import type { ClosedLot } from './lot-types';
import { buildLots } from './lots';
import { yearCredits } from './records-year';

const MAX_UNREADABLE_LINES = 200;
const MAX_LOT_LINES = 500;
const PRICE_AND_FEE_TOLERANCE = 1000n; // $0.00001
const TOTALS_TOLERANCE = 1_000_000n; // $0.01

const money = (units: bigint): string => dollars(units, 8);
const abs = (n: bigint): bigint => (n < 0n ? -n : n);
const second = (ms: number): number => Math.floor(ms / 1000);

const TIME = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

/** "yyyy-mm-dd hh:mm:ss" of an instant in US Eastern, 24-hour; "?" when the instant isn't usable. */
function easternTime(ms: number): string {
  if (!Number.isFinite(ms)) return '?';
  try {
    const p: Record<string, string> = {};
    for (const part of TIME.formatToParts(new Date(ms))) p[part.type] = part.value;
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  } catch {
    return '?';
  }
}

/** The last day of the month a yyyy-mm-dd is in. */
function endOfMonth(date: string): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${date.slice(0, 7)}-${String(last).padStart(2, '0')}`;
}

/** One of improvedbroccoli's closed lots with its money in $0.00000001, as Kalshi's file has it. */
interface ImprovedbroccoliLot {
  lot: ClosedLot;
  entry: bigint;
  exit: bigint;
  openFee: bigint;
  closeFee: bigint;
  pnlWithoutFees: bigint;
  pnlWithFees: bigint;
}

function improvedbroccoliLot(lot: ClosedLot): ImprovedbroccoliLot {
  const openFee = BigInt(lot.openFee) * 100n;
  const closeFee = BigInt(lot.closeFee) * 100n;
  const pnlWithoutFees = BigInt(lot.count) * (BigInt(lot.exitPrice) - BigInt(lot.entryPrice)) * 100n;
  return { lot, entry: BigInt(lot.entryPrice) * 10_000n, exit: BigInt(lot.exitPrice) * 10_000n, openFee, closeFee, pnlWithoutFees, pnlWithFees: pnlWithoutFees - openFee - closeFee };
}

const key = (ticker: string, side: string, count: number): string => JSON.stringify([ticker, side, count]);

const byImprovedbroccoli = (a: ImprovedbroccoliLot, b: ImprovedbroccoliLot): number =>
  a.lot.closedMs - b.lot.closedMs ||
  a.lot.openedMs - b.lot.openedMs ||
  a.lot.subaccount - b.lot.subaccount ||
  (a.lot.openTradeId < b.lot.openTradeId ? -1 : a.lot.openTradeId > b.lot.openTradeId ? 1 : 0);

const byKalshi = (a: KalshiLotRow, b: KalshiLotRow): number => a.closedMs - b.closedMs || a.openedMs - b.openedMs || a.line - b.line;

/** What differs between a row and a lot paired with it, in the owner's words; '' when nothing does. */
function whatDiffers(r: KalshiLotRow, k: ImprovedbroccoliLot, pass: 1 | 2 | 3): string {
  const parts: string[] = [];
  const figure = (name: string, kalshi: bigint, improvedbroccoli: bigint): void => {
    if (abs(kalshi - improvedbroccoli) > PRICE_AND_FEE_TOLERANCE) parts.push(`${name}: Kalshi ${money(kalshi)}, improvedbroccoli ${money(improvedbroccoli)}`);
  };
  figure('entry price', r.entry, k.entry);
  figure('exit price', r.exit, k.exit);
  figure('open fee', r.openFee, k.openFee);
  figure('close fee', r.closeFee, k.closeFee);
  figure('P&L before fees', r.pnlWithoutFees, k.pnlWithoutFees);
  figure('P&L with fees', r.pnlWithFees, k.pnlWithFees);
  if (pass === 2) parts.push(`closed: Kalshi ${easternTime(r.closedMs)}, improvedbroccoli ${easternTime(k.lot.closedMs)}`);
  if (pass === 3) parts.push(`opened: Kalshi ${easternTime(r.openedMs)}, improvedbroccoli ${easternTime(k.lot.openedMs)}`);
  return parts.join('; ');
}

const sum = (rows: readonly bigint[]): bigint => rows.reduce((a, b) => a + b, 0n);

/**
 * Checks a tax year's lots (from the ledger's fills and records) against the rows of Kalshi's file already read. See the header for the
 * rules. `read.unreadable` are the lines the reader couldn't use.
 */
export function matchKalshiRows(
  fills: readonly PrivateFill[],
  records: readonly ExportRecord[],
  read: { rows: readonly KalshiLotRow[]; unreadable: readonly { line: number; reason: string }[] },
  year: number,
): RecordsCheck {
  const prefix = `${String(year).padStart(4, '0')}-`;
  const inYear = (ms: number): boolean => easternDate(ms)?.startsWith(prefix) === true;

  // Kalshi's rows of the year, and the file's last day.
  const rows = read.rows.filter((r) => inYear(r.closedMs)).sort(byKalshi);
  const otherYears = read.rows.length - rows.length;
  let through: string | null = null;
  if (rows.length > 0) {
    const latest = easternDate((rows[rows.length - 1] as KalshiLotRow).closedMs); // sorted by close
    through = latest === null ? null : endOfMonth(latest);
  }

  // improvedbroccoli's lots of the year, those to `through` compared and the rest counted.
  const { settlements } = lotSettlements(records);
  const ofYear = buildLots(fills, settlements).closed.filter((l) => inYear(l.closedMs));
  const compared: ImprovedbroccoliLot[] = [];
  let afterFile = 0;
  for (const l of ofYear) {
    const date = easternDate(l.closedMs);
    if (through === null || date === null || date > through) afterFile += 1;
    else compared.push(improvedbroccoliLot(l));
  }
  compared.sort(byImprovedbroccoli);

  // Three passes, each of Kalshi's rows taking, among the unused lots of its key that meet the pass, the first whose figures all agree,
  // else the first that meets it (rows and lots at equal times may come in different orders).
  const lotsByKey = new Map<string, ImprovedbroccoliLot[]>();
  for (const k of compared) {
    const id = key(k.lot.ticker, k.lot.side, k.lot.count);
    const list = lotsByKey.get(id);
    if (list) list.push(k);
    else lotsByKey.set(id, [k]);
  }
  const used = new Set<ImprovedbroccoliLot>();
  const agrees = (r: KalshiLotRow, k: ImprovedbroccoliLot): boolean => whatDiffers(r, k, 1) === '';
  const pairs = new Map<KalshiLotRow, { lot: ImprovedbroccoliLot; pass: 1 | 2 | 3 }>();
  const passes: [1 | 2 | 3, (r: KalshiLotRow, k: ImprovedbroccoliLot) => boolean][] = [
    [1, (r, k) => second(r.openedMs) === second(k.lot.openedMs) && second(r.closedMs) === second(k.lot.closedMs)],
    [2, (r, k) => second(r.openedMs) === second(k.lot.openedMs)],
    [3, (r, k) => second(r.closedMs) === second(k.lot.closedMs)],
  ];
  for (const [pass, meets] of passes) {
    for (const r of rows) {
      if (pairs.has(r)) continue;
      const list = lotsByKey.get(key(r.ticker, r.side, r.count));
      if (!list) continue;
      let at = -1;
      for (let i = 0; i < list.length; i++) {
        const k = list[i] as ImprovedbroccoliLot;
        if (!meets(r, k)) continue;
        if (at < 0) at = i;
        if (agrees(r, k)) {
          at = i;
          break;
        }
      }
      if (at >= 0) {
        const found = list.splice(at, 1)[0] as ImprovedbroccoliLot; // a used lot leaves its key's list
        used.add(found);
        pairs.set(r, { lot: found, pass });
      }
    }
  }

  // The pairs, and the lots that need a look.
  let matched = 0;
  const different: RecordsCheckLot[] = [];
  const onlyKalshi: RecordsCheckLot[] = [];
  for (const r of rows) {
    const pair = pairs.get(r);
    const base = { market: r.ticker, side: r.side, count: countText(r.count) };
    if (!pair) {
      onlyKalshi.push({ status: 'only-kalshi', ...base, opened: easternTime(r.openedMs), closed: easternTime(r.closedMs), what: '' });
      continue;
    }
    const what = whatDiffers(r, pair.lot, pair.pass);
    if (what === '') matched += 1;
    else different.push({ status: 'different', ...base, opened: easternTime(pair.lot.lot.openedMs), closed: easternTime(pair.lot.lot.closedMs), what });
  }
  const onlyImprovedbroccoli: RecordsCheckLot[] = compared
    .filter((k) => !used.has(k))
    .map((k) => ({
      status: 'only-improvedbroccoli' as const,
      market: k.lot.ticker,
      side: k.lot.side,
      count: countText(k.lot.count),
      opened: easternTime(k.lot.openedMs),
      closed: easternTime(k.lot.closedMs),
      what: '',
    }));
  const lotLines = [...different, ...onlyKalshi, ...onlyImprovedbroccoli];

  // Totals.
  const kalshiWithFees = sum(rows.map((r) => r.pnlWithFees));
  const kalshiWithoutFees = sum(rows.map((r) => r.pnlWithoutFees));
  const kalshiFees = sum(rows.map((r) => r.openFee + r.closeFee));
  const improvedbroccoliWithFees = sum(compared.map((k) => k.pnlWithFees));
  const improvedbroccoliWithoutFees = sum(compared.map((k) => k.pnlWithoutFees));
  const improvedbroccoliFees = sum(compared.map((k) => k.openFee + k.closeFee));
  const totalsAgree =
    !(rows.length === 0 && afterFile > 0) &&
    abs(kalshiWithFees - improvedbroccoliWithFees) <= TOTALS_TOLERANCE && abs(kalshiWithoutFees - improvedbroccoliWithoutFees) <= TOTALS_TOLERANCE && abs(kalshiFees - improvedbroccoliFees) <= TOTALS_TOLERANCE;

  // Credits, to the file's last day (none when the file has no row in the year).
  const creditSum = through === null ? null : yearCredits(records, year, through);
  const credits = (creditSum?.total ?? 0n) * 100n;

  // Subtraders.
  const subtraders = new Map<string, { rows: number; subaccounts: Set<number> }>();
  for (const r of rows) {
    const s = subtraders.get(r.subtrader) ?? { rows: 0, subaccounts: new Set<number>() };
    s.rows += 1;
    const pair = pairs.get(r);
    if (pair) s.subaccounts.add(pair.lot.lot.subaccount);
    subtraders.set(r.subtrader, s);
  }

  const unreadable = read.unreadable.map((u) => `Line ${u.line}: ${u.reason.replace(/\.$/, '')}.`);
  return {
    year,
    rows: rows.length,
    otherYears,
    through,
    afterFile,
    matched,
    different: different.length,
    onlyKalshi: onlyKalshi.length,
    onlyImprovedbroccoli: onlyImprovedbroccoli.length,
    kalshi: { withFees: money(kalshiWithFees), withoutFees: money(kalshiWithoutFees), fees: money(kalshiFees) },
    improvedbroccoli: { withFees: money(improvedbroccoliWithFees), withoutFees: money(improvedbroccoliWithoutFees), fees: money(improvedbroccoliFees) },
    totalsAgree,
    credits: money(credits),
    kalshiWithCredits: money(kalshiWithFees + credits),
    creditsUnreadable: creditSum?.unreadable ?? 0,
    subtraders: [...subtraders.entries()]
      .map(([id, s]) => ({ id, rows: s.rows, subaccounts: [...s.subaccounts].sort((a, b) => a - b) }))
      .sort((a, b) => b.rows - a.rows || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    unreadable: { count: unreadable.length, lines: unreadable.slice(0, MAX_UNREADABLE_LINES) },
    lots: { count: lotLines.length, lines: lotLines.slice(0, MAX_LOT_LINES) },
  };
}

/** Reads Kalshi's transactions file and checks a tax year against it. `{ ok: false, reason }` when the reader refuses the file. Never throws. */
export function checkKalshiFile(fills: readonly PrivateFill[], records: readonly ExportRecord[], csv: string, year: number): RecordsCheckOutcome {
  try {
    const read = readKalshiTransactions(csv);
    if (!read.ok) return { ok: false, reason: read.reason };
    return { ok: true, check: matchKalshiRows(fills, records, read, year) };
  } catch {
    return { ok: false, reason: "The check couldn't be worked out." };
  }
}
