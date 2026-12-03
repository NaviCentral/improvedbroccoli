/**
 * The trade ledger's shared shapes (docs/ledger.md; KaDesk's decision 22): what a fill and an account record look like on their way in and
 * once stored, the methods the ledger's worker thread serves, the messages between the core and that worker, and where the file lives.
 * The ledger keeps fills, records, lots, P&L and the exports; its order half went with decision 53 (the owner's 165a).
 *
 * The ledger is the owner's financial record: one SQLite file per environment, `<data>/<environment>/ledger.db`, written on a worker
 * thread of its own with every write flushed to disk. A fill is kept twice over: its fields in improvedbroccoli's units (money.ts: prices in
 * $0.0001, counts in 0.01 contracts, money in $0.000001, times in Unix milliseconds), and Kalshi's message exactly as received.
 * Nothing here is logged: no ID, ticker, price, count or message text leaves the ledger except to its file.
 */
import path from 'node:path';
import type { PrivateFill } from '../live/private-messages';
import type { ExportRecord } from './ledger-export';

export type LedgerEnvironment = 'production';

/** Where a fill came from: the private feed's `fill` channel, or a REST fill read (the fill catch-up, step 10a). */
export type FillSource = 'feed' | 'rest';

/** One fill on its way into the ledger. */
export interface LedgerFillInput {
  source: FillSource;
  /** When the core received it (the core's clock, Unix milliseconds). */
  receivedAtMs: number;
  /** The fill's fields in improvedbroccoli's units, as the private feed's parser reads them (a REST fill is read into the same shape). */
  fill: PrivateFill;
  /** Kalshi's message exactly as received: the whole frame's text for the feed, the fill's JSON for a REST read. */
  raw: string;
}

/**
 * What `addFill` did:
 *  - `added`: the first copy of this `trade_id`;
 *  - `repeat`: the same facts as the copy already kept (or as a copy already kept beside it), so nothing was written;
 *  - `extra`: no fact differs, but this copy has an optional fact the kept one lacks (its subaccount, say); the first copy stays as it
 *    was, and this one is kept beside it, so nothing it adds is lost;
 *  - `conflict`: a fact differs from the copy already kept; the first copy stays as it was, and this one is kept beside it.
 */
export type AddFillResult = 'added' | 'repeat' | 'extra' | 'conflict';

/** A fill as the ledger keeps it. */
export interface StoredFill {
  environment: LedgerEnvironment;
  source: FillSource;
  receivedAtMs: number;
  fill: PrivateFill;
  raw: string;
}

/**
 * Kalshi's account records other than fills (step 6b; KaDesk's decision 22 points 5 and 7), each stored exactly as received (its JSON):
 *  - `settlement`: an item of `GET /portfolio/settlements`, read per subaccount (an item names none);
 *  - `deposit`, `withdrawal`: items of `GET /portfolio/deposits` and `/portfolio/withdrawals` (each has an `id`; its status changes);
 *  - `credit`: an item of `GET /portfolio/credit_history` (`credit_id`);
 *  - `subaccount-transfer`: an item of `GET /portfolio/subaccounts/transfers` (`transfer_id`; KaDesk's decision 23 point 1);
 *  - `internal-transfer`: an item of `GET /portfolio/intra_exchange_instance_transfers` (`transfer_id`; KaDesk's decision 23 point 1);
 *  - `year-end`: a position held at a calendar year's end with its market's prices, and one summary per year (KaDesk's decision 22 point 7,
 *    KaDesk's decision 23 point 2);
 *  - `market-result` (the records backfill, Kenning's decision 65): improvedbroccoli's own summary of a market read during the backfill, kept for a market the
 *    owner held that settled before Kalshi's historical cutoff: key the market's ticker, no subaccount, record time the settlement time (ms),
 *    `raw` = `{ ticker, status, result, yes_payout, settled_ms, endpoint }` (`yes_payout` in $0.0001: 10000 for YES, 0 for NO, the settlement value
 *    for a scalar; `endpoint` 'live' or 'historical'; `settled_ms_from: 'close'` when the time is the close time). Never read from Kalshi by the
 *    account-records reader, and not part of the ledger export;
 *  - `interest` (the records phase's step 3, Kenning's decision 65): the interest the owner typed in from Kalshi's 1099-INT for a tax year: key the year
 *    (`"2026"`), no subaccount, record time the time it was typed in, `raw` = `{ year, amount_dollars, entered_ms }` (`amount_dollars` a string
 *    of dollars with two decimals, or null for none; `entered_ms` the time typed in, so that typing an earlier amount again is a new version). Never
 *    read from Kalshi, and not part of the ledger export.
 */
export type RecordKind =
  | 'settlement'
  | 'deposit'
  | 'withdrawal'
  | 'credit'
  | 'subaccount-transfer'
  | 'internal-transfer'
  | 'year-end'
  | 'market-result'
  | 'interest';
export const RECORD_KINDS: readonly RecordKind[] = [
  'settlement',
  'deposit',
  'withdrawal',
  'credit',
  'subaccount-transfer',
  'internal-transfer',
  'year-end',
  'market-result',
  'interest',
];

/** A fill the ledger holds, in brief (for the late year-end record, KaDesk's decision 23 point 2). */
export interface FillBrief {
  tradeId: string;
  ticker: string;
  /** The fill's subaccount, 0 when it names none. */
  subaccount: number;
  tsMs: number;
}

/** One account record on its way into the ledger. */
export interface LedgerRecordInput {
  kind: RecordKind;
  /**
   * The record's identity within its kind (1 to 300 characters): Kalshi's own ID for a deposit or a withdrawal (`id`) and a credit
   * (`credit_id`); `<subaccount>|<ticker>|<settled_time>` for a settlement, which has no ID; `<year>|<subaccount>|<ticker>` for a year-end value.
   */
  key: string;
  /** The subaccount the record belongs to, when known (settlements and year-end values are read per subaccount); left out otherwise. */
  subaccount?: number;
  /** The record's own time in Unix milliseconds, when it has one (a settlement's `settled_time`, a deposit's `created_ts`, a credit's `created_time`). */
  recordTimeMs?: number;
  /** When the core received it (the core's clock, Unix milliseconds). */
  receivedAtMs: number;
  /** Kalshi's item exactly as received: its JSON (1 to 65,536 characters). */
  raw: string;
}

/**
 * What `addRecord` did:
 *  - `added`: the first copy of this kind and key;
 *  - `repeat`: the same `raw` as a version already kept, so nothing was written;
 *  - `changed`: a new version of a record already kept (a deposit that went from pending to applied, say): kept beside the earlier ones,
 *    which are never changed.
 */
export type AddRecordResult = 'added' | 'repeat' | 'changed';

/** One kept version of an account record. */
export interface StoredRecord {
  kind: RecordKind;
  key: string;
  environment: LedgerEnvironment;
  subaccount?: number;
  recordTimeMs?: number;
  receivedAtMs: number;
  raw: string;
}

/**
 * What `backUpDaily` did (step 6c; KaDesk's decision 21 point 4):
 *  - `made`: a daily backup was made and checked, and the oldest daily backups beyond 3 were deleted;
 *  - `made-kept`: a daily backup was made and checked, but another daily backup that would have been deleted was kept, because the
 *    live file lacks some of its rows or it couldn't be read (or the folder couldn't be listed, and none was deleted): KaDesk's decision 24
 *    point 1 (the ledger only grows, so the live file was replaced or damaged);
 *  - `not-due`: a daily backup made in the 24 hours before `nowMs` is there, so nothing was done.
 */
export type DailyBackupResult = 'made' | 'made-kept' | 'not-due';

/** The methods the ledger's worker serves (the only way to reach the file). All are synchronous inside the worker. */
export interface LedgerApi {
  addFill(input: LedgerFillInput): AddFillResult;
  fillCount(): number;
  conflictCount(): number;
  getFill(tradeId: string): StoredFill | undefined;
  /** The subaccounts the ledger's fills name, ascending, with a fill that names none counted as the primary account (0); always includes 0. */
  fillSubaccounts(): number[];
  /** The fills with `tsMs` at or after `fromMs`, oldest first, in brief. */
  fillsSince(fromMs: number): FillBrief[];
  /**
   * A read only (the page's chart markers): the NEWEST `limit` (1 to 10,000) fills of one market and one account (`subaccount`, 0 to 63) with
   * `tsMs` at or after `fromMs`, returned oldest first (then by trade ID), each as the ledger holds its facts (not its raw text). Throws
   * 'a request could not be read' for a bad argument.
   */
  marketFills(ticker: string, fromMs: number, limit: number, subaccount: number): PrivateFill[];
  /**
   * Everything the ledger export needs (Kenning's decision 66): every fill, every subaccount, oldest first (by time, then trade ID), each with its subaccount
   * resolved as `marketFills` does (always set); and the latest version of every account record (any kind; the mapper picks), each with its kind,
   * key, its own time and Kalshi's item as received. Writes nothing.
   */
  exportSource(): { fills: PrivateFill[]; records: ExportRecord[] };
  /**
   * The markets the ledger's fills name (every subaccount, production rows; ascending), and those with a settlement record (its JSON's `ticker`) or a
   * market-result record (its key) (ascending, no repeats): what the records backfill reads to know which markets still need a result. Writes nothing.
   */
  backfillTickers(): { held: string[]; settled: string[] };
  /** The earliest of the fills' `tsMs`, or undefined when the ledger holds no fill (conflict copies don't count). */
  earliestHeldMs(): number | undefined;
  /** The fill catch-up's mark (Kalshi's time, Unix ms, kept in the file's `meta`), or undefined when there is none or it can't be read. */
  fillMarkMs(): number | undefined;
  /** Keeps the catch-up's mark; throws 'a request could not be read' (writing nothing) for anything but a safe whole number above 0. */
  setFillMarkMs(ms: number): void;
  addRecord(input: LedgerRecordInput): AddRecordResult;
  /** Records kept (every version counted) of one kind, or of every kind. */
  recordCount(kind?: RecordKind): number;
  /** Every kept version of one record, oldest first. */
  getRecordVersions(kind: RecordKind, key: string): StoredRecord[];
  /** The latest `recordTimeMs` kept for a kind (and a subaccount, when given), or undefined when none has one. */
  latestRecordTimeMs(kind: RecordKind, subaccount?: number): number | undefined;
  schemaVersion(): number;
  /** SQLite's `PRAGMA quick_check` came back `ok`. */
  quickCheck(): boolean;
  /** Makes the daily backup when none was made in the 24 hours before `nowMs` (the core's clock, Unix milliseconds); keeps the newest 3. */
  backUpDaily(nowMs: number): DailyBackupResult;
}

export const LEDGER_METHODS = [
  'addFill',
  'fillCount',
  'conflictCount',
  'getFill',
  'fillSubaccounts',
  'fillsSince',
  'marketFills',
  'exportSource',
  'backfillTickers',
  'earliestHeldMs',
  'fillMarkMs',
  'setFillMarkMs',
  'addRecord',
  'recordCount',
  'getRecordVersions',
  'latestRecordTimeMs',
  'schemaVersion',
  'quickCheck',
  'backUpDaily',
] as const;
export type LedgerMethod = (typeof LEDGER_METHODS)[number];

/** What the worker thread is started with (`workerData`). */
export interface LedgerWorkerData {
  file: string;
  environment: LedgerEnvironment;
}

/** From the core to the worker. */
export type LedgerRequest = { type: 'call'; id: number; method: LedgerMethod; args: unknown[] } | { type: 'close' };

/**
 * From the worker to the core. `failed` and every `error` carry a fixed phrase only (never SQLite's text, which can hold a path or data).
 * After `failed` or `closed` the worker exits.
 */
export type LedgerReply =
  | { type: 'ready'; schemaVersion: number }
  | { type: 'failed'; reason: string }
  | { type: 'result'; id: number; ok: true; value: unknown }
  | { type: 'result'; id: number; ok: false; error: string }
  | { type: 'closed' };

/** The part of a `worker_threads` Worker the client uses (a test can supply its own). */
export interface LedgerWorkerLike {
  postMessage(message: LedgerRequest): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): unknown;
}

/** The ledger file of an environment, inside the run's data folder (a simulated run has a data folder of its own). */
export function ledgerFile(dataDir: string, environment: LedgerEnvironment): string {
  return path.join(dataDir, environment, 'ledger.db');
}
