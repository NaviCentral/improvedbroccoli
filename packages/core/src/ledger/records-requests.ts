/**
 * The Records section's requests (Kenning's decisions 65 to 67; the records phase, docs/ledger.md): the ledger export, the records backfill, a tax
 * year's figures and the interest typed in, the check against Kalshi's file and the Form 8949 export. `createRecordsReads` is the core's
 * end (each read takes the whole ledger and works the answer out; none while the ledger is not ready) and `answerRecordsRequest` the data
 * channel's (the reply for each request, the same words when nothing is wired). Account data: this module never logs.
 */
import type { CoreToUi, Form8949File, LedgerExportRow, RecordsCheckOutcome, RecordsYear, UiToCore } from '@improvedbroccoli/protocol';
import type { RecordsBackfill } from './backfill';
import { form8949File } from './form-8949-export';
import { ledgerExportRows } from './ledger-export';
import type { LedgerService } from './ledger-service';
import { checkKalshiFile } from './records-check';
import { interestRecord, recordsYear } from './records-year';

/** What the reads use of the ledger's service; `exportSource` is optional so a test's stand-in need not have it. */
export type RecordsLedger = Pick<LedgerService, 'isReady' | 'addRecord'> & Partial<Pick<LedgerService, 'exportSource'>>;

/** Each read gives a promise of its answer, or undefined while the ledger can't be read (the backfill: while it is not built). */
export interface RecordsReads {
  /** The ledger export's rows (Kenning's decision 66): the whole ledger, every subaccount. */
  ledgerExport(): Promise<LedgerExportRow[]> | undefined;
  /** The records backfill (the records phase's step 2); undefined until it is built. */
  backfill(): RecordsBackfill | undefined;
  /** A tax year's figures (step 3; `year` null for the current one), worked out from the whole ledger at each ask. */
  year(year: number | null): Promise<RecordsYear> | undefined;
  /**
   * The interest typed in from Kalshi's 1099-INT (Kenning's decision 65 point 4): a record of the ledger's own (kind `interest`, a new version at each
   * save), then the year's figures read after it (the worker answers in order, so they include it).
   */
  interest(year: number, amount: string | null): Promise<RecordsYear> | undefined;
  /** The check against Kalshi's transactions CSV (step 4): the whole ledger read, then the file read and matched to the year's lots. */
  check(year: number, csv: string): Promise<RecordsCheckOutcome> | undefined;
  /** A tax year's Form 8949 export (step 5): the whole ledger read, the year's rows built into the CSV's text and the sheet. */
  form8949(year: number): Promise<Form8949File> | undefined;
}

export function createRecordsReads(deps: { ledger: () => RecordsLedger | undefined; backfill: () => RecordsBackfill | undefined; now?: () => number }): RecordsReads {
  const now = deps.now ?? ((): number => Date.now()); // read at each ask, as the core's wiring did
  type Source = Awaited<ReturnType<LedgerService['exportSource']>>;
  // The ledger is read at each ask; `first` (the interest's save) is done before the read.
  const fromLedger = <T>(work: (source: Source) => T, first?: (l: RecordsLedger) => Promise<unknown>): Promise<T> | undefined => {
    const l = deps.ledger();
    if (!l?.isReady() || !l.exportSource) return undefined;
    return (first ? first(l).then(() => l.exportSource!()) : l.exportSource()).then(work);
  };
  return {
    ledgerExport: () => fromLedger((s) => ledgerExportRows(s.fills, s.records)),
    backfill: () => deps.backfill(),
    year: (year) => fromLedger((s) => recordsYear(s.fills, s.records, year, now())),
    interest: (year, amount) => fromLedger((s) => recordsYear(s.fills, s.records, year, now()), (l) => l.addRecord(interestRecord(year, amount, now()))),
    check: (year, csv) => fromLedger((s) => checkKalshiFile(s.fills, s.records, csv, year)),
    form8949: (year) => fromLedger((s) => form8949File(s.fills, s.records, year)),
  };
}

export type RecordsRequest = Extract<UiToCore, { type: 'ledger-export' | 'records-backfill' | 'records-year' | 'records-interest' | 'records-check' | 'records-8949' }>;

export function isRecordsRequest(m: UiToCore): m is RecordsRequest {
  return m.type === 'ledger-export' || m.type === 'records-backfill' || m.type === 'records-year' || m.type === 'records-interest' || m.type === 'records-check' || m.type === 'records-8949';
}

/** Answers one request: its result, or an error in fixed words when nothing is wired; a cancelled ask (the signal aborted) gets no answer, and an interest already handed to the ledger is kept all the same. */
export async function answerRecordsRequest(m: RecordsRequest, reads: RecordsReads | undefined, reply: (msg: CoreToUi) => void, signal: AbortSignal): Promise<void> {
  if (m.type === 'records-backfill') {
    const backfill = reads?.backfill();
    if (!backfill) {
      reply({ type: 'error', id: m.id, message: 'the records backfill is not available' });
      return;
    }
    if (m.action === 'start') backfill.start();
    else if (m.action === 'cancel') backfill.cancel();
    reply({ type: 'records-backfill-state', id: m.id, state: backfill.state() });
    return;
  }
  let read: Promise<CoreToUi> | undefined;
  switch (m.type) {
    case 'ledger-export':
      read = reads?.ledgerExport()?.then((rows): CoreToUi => ({ type: 'ledger-export-result', id: m.id, rows }));
      break;
    case 'records-year':
      read = reads?.year(m.year)?.then((figures): CoreToUi => ({ type: 'records-year-result', id: m.id, figures }));
      break;
    case 'records-interest':
      read = reads?.interest(m.year, m.amount)?.then((figures): CoreToUi => ({ type: 'records-year-result', id: m.id, figures }));
      break;
    case 'records-check':
      read = reads?.check(m.year, m.csv)?.then((outcome): CoreToUi => ({ type: 'records-check-result', id: m.id, outcome }));
      break;
    case 'records-8949':
      read = reads?.form8949(m.year)?.then((file): CoreToUi => ({ type: 'records-8949-result', id: m.id, file }));
      break;
    default: {
      // A request added to RecordsRequest without its case here fails the typecheck, never answering as another.
      const unhandled: never = m;
      void unhandled;
    }
  }
  if (!read) {
    reply({ type: 'error', id: m.id, message: 'the ledger is not available' });
    return;
  }
  const answer = await read;
  if (!signal.aborted) reply(answer);
}
