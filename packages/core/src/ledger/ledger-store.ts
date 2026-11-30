/**
 * The trade ledger's SQLite store (docs/ledger.md; KaDesk's decision 22): the owner's financial record, one file per environment.
 *
 * The rules this file keeps:
 *  - Append-only. `fills` and `fill_conflicts` have triggers that abort every UPDATE and DELETE, so a stored fill is never changed. Two
 *    more triggers stop `INSERT OR REPLACE` (SQLite's REPLACE deletes the old row without firing DELETE triggers): an insert into `fills`
 *    of a `trade_id` already there aborts, and an insert into `fill_conflicts` of a (`trade_id`, `facts`) already there is ignored. Every
 *    open creates any missing trigger (a file from an earlier build gains them) and refuses a file whose tables or triggers are missing.
 *  - Durable. WAL with `synchronous = FULL`: a write is on disk before `addFill` returns. Every `addFill` is one `BEGIN IMMEDIATE`
 *    transaction, rolled back on any throw.
 *  - One environment per file. `meta.environment` is set when the file is made; a file of the other environment is refused, and so is
 *    a file whose `schema_version` is newer than this code's.
 *  - A fill is checked before anything is written; anything malformed throws and writes nothing.
 *  - Fills are keyed by `trade_id`. A second copy with the same facts is a `repeat` (nothing written: the source, the receipt time and
 *    the raw text are not facts). The facts are the required fields (the time to the second, since a REST copy can differ in the
 *    milliseconds), and each optional field when both copies carry it. A fact that differs makes a `conflict`: the first row stays as it
 *    was and the other copy goes to `fill_conflicts`, once (`UNIQUE (trade_id, facts)`; the `facts` string holds the time to the second
 *    too), with `differs` naming the facts that differ. If nothing differs but the new copy has optional facts the kept row lacks, it is
 *    kept too, as an `extra`: the same table, `differs` = `adds:` and those fact names, so nothing it adds (a subaccount, say) is lost.
 *    A copy that both differs and adds is a conflict. `conflictCount()` counts only conflicts, not extras.
 *  - A copy whose time falls across a second boundary from the kept one (...999 ms against ...000 ms) is taken for a conflict; that fails
 *    safe (one extra row, nothing lost).
 *  - `records` (version 2) keeps Kalshi's account records other than fills (settlements, deposits, withdrawals, credits, year-end values),
 *    each version exactly as received, append-only too: a record is keyed by (`kind`, `key`); the same `raw` again is a `repeat` (nothing
 *    written), a different `raw` is kept beside the earlier ones as `changed`. A trigger ignores an insert of a (kind, key, raw) already
 *    kept, so REPLACE can't delete one. Every `addRecord` is checked first (anything malformed throws and writes nothing) and is one
 *    `BEGIN IMMEDIATE` transaction.
 *    Versions are kept by what was received, so a record that goes A, then B, then A again has two versions, not three: the second A
 *    is a `repeat` of the first. The highest `id` is therefore NOT always the current state (here it is B, though A came last). A
 *    reader wanting the latest version takes the one with the latest `received_at_ms` among the versions kept; a repeat's receipt
 *    time isn't kept, so after A, B, A the record's current text is only known to be A or B: say so, don't guess.
 *  - Schema changes back the file up first. Opening a version 1, 2, 3 or 4 file makes a consistent copy (`VACUUM INTO`) in `ledger-backups`
 *    beside it, into a file made exclusively (a name already taken refuses and deletes nothing of another's), flushes it to disk and
 *    checks it (read-only: the quick check, and the same number of fills and conflicts as the live file, and from version 2 records and
 *    order rows too);
 *    if the copy can't be made or fails its check, our copy is deleted and the open is refused with nothing changed. Then one
 *    transaction makes what the file lacks (`records`, `order_events`, `audit_log`, their triggers) and sets the version; a failure rolls back,
 *    leaving the old version and the backup. Only after that commit are the oldest backups deleted (the newest 3 kept).
 *  - The daily backup (step 6c, `backUpDaily`): when no daily backup's name carries a time in the 24 hours up to the time given, a
 *    consistent copy is made into a `.partial` file made exclusively, flushed to disk and checked (the same check: it opens read-only,
 *    passes the quick check, and holds as many fills, kept copies, records, order rows and audit rows as the live file), and only then renamed to `ledger-daily-<UTC stamp>.db`; so a copy cut short is never taken for a backup. The oldest daily
 *    backups are then deleted, keeping 3 (the new one among them; a name with a time later than now ranks oldest), but a backup is
 *    deleted only when the live file holds every row of it; one it can't read, one with a row the live file lacks, and one with a table
 *    the check doesn't cover are kept (KaDesk's decision 24 point 1). It never touches the migration backups, and they never touch it.
 *  - `order_events` (version 3; step 7a, order-events.ts) keeps the committed orders: each order committed before it's sent, and each
 *    later step a row of its own, append-only like the rest (KaDesk's decision 24 points 2 and 3). Version 4 (step 7b-iii, KaDesk's decision 28) adds no
 *    table: its `amended` rows carry an order's new maximum, which a build before it would leave out of the day's cost, so such a build
 *    refuses the file ('the ledger file is newer than this improvedbroccoli'). Opening a version 1, 2 or 3 file updates it to version 4 in one
 *    transaction, after a checked backup, as above (one backup for the whole update).
 *  - `audit_log` (version 5; step 9c-iii, KaDesk's decisions 40 point 5 and 43 point 6) keeps one row per order action and per stop the owner sets
 *    or clears (an intent, a cancel, a lock, an unlock, a latch, a re-arm), append-only like the rest: update, delete and an insert over
 *    a stored id abort. Each `addAudit` is checked first (anything malformed throws 'an audit row could not be read' and writes
 *    nothing), stamped with the store's own clock (`received_at_ms`) and is one statement in its own transaction. Fixed words and codes
 *    only (never a price, a count, Kalshi's text or an ID other than the order's key); a ticker only on an intent or a cancel. Opening a
 *    version 1, 2, 3 or 4 file updates it to version 5 in one transaction, after a checked backup, as above; the checked backups and
 *    the daily backup's keep check count and hold its rows too.
 *  - Integers stay integers (improvedbroccoli's units, money.ts); every value is a bound parameter.
 *
 * Nothing here logs. Errors carry fixed phrases only: never an ID, ticker, price, count, path or message text.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { PrivateFill } from '../live/private-messages';
import type { ExportRecord } from './ledger-export';
import { RECORD_KINDS } from './types';
import { addOrderStep, AMENDED_DATE_INDEX, commitOrder, dayCost, endedOrdersSince, getOrder, latestLocalDate, LOWER_UUID, openOrders, ORDER_ID_INDEX, ORDER_TABLES, orderKeyFor, orderSteps } from './order-events';
import type {
  AddFillResult,
  AuditAddResult,
  AuditInput,
  AuditKind,
  AuditRow,
  AuditSource,
  AddRecordResult,
  CommittedOrder,
  DailyBackupResult,
  EndedOrder,
  FillBrief,
  FillSource,
  LedgerApi,
  LedgerEnvironment,
  LedgerFillInput,
  LedgerRecordInput,
  OrderCommitInput,
  OrderCommitResult,
  OrderEvent,
  OrderStepInput,
  OrderStepResult,
  RecordKind,
  StoredFill,
  StoredRecord,
} from './types';

const SCHEMA_VERSION = 5;
const BACKUP_FOLDER = 'ledger-backups';
const BACKUPS_KEPT = 3;
const MAX_KEY = 300;
const MAX_SUBACCOUNT = 63;
const BAD_RECORD = 'a record could not be read';
const MAX_RAW = 65_536;
const MAX_PRICE = 10_000;
const MAX_TEXT = 200;
const BAD_FILL = 'a fill could not be read';
const BAD_REQUEST = 'a request could not be read';

const FACT_COLUMNS = `trade_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('demo','production')),
  subaccount INTEGER,
  order_id TEXT NOT NULL,
  client_order_id TEXT,
  ticker TEXT NOT NULL,
  is_taker INTEGER NOT NULL CHECK (is_taker IN (0,1)),
  outcome_side TEXT NOT NULL,
  book_side TEXT,
  purchased_side TEXT,
  action TEXT,
  yes_price INTEGER NOT NULL,
  count INTEGER NOT NULL,
  fee INTEGER NOT NULL,
  post_position INTEGER,
  ts_ms INTEGER NOT NULL,
  exchange_index INTEGER,
  source TEXT NOT NULL CHECK (source IN ('feed','rest')),
  received_at_ms INTEGER NOT NULL,
  raw TEXT NOT NULL`;

const TABLES_V1 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
CREATE TABLE fills (
  ${FACT_COLUMNS.replace('trade_id TEXT NOT NULL', 'trade_id TEXT NOT NULL PRIMARY KEY')}
);
CREATE TABLE fill_conflicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ${FACT_COLUMNS},
  differs TEXT NOT NULL,
  facts TEXT NOT NULL,
  UNIQUE (trade_id, facts)
);
`;

/** Version 2 adds `records`: Kalshi's account records other than fills, each version kept exactly as received. No CHECK on `kind`: the code checks it. */
// The UNIQUE (kind, record_key, raw) index also serves lookups by (kind, record_key), its prefix, so there is no separate index for that.
const TABLES_V2 = `
CREATE TABLE records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  record_key TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('demo','production')),
  subaccount INTEGER,
  record_time_ms INTEGER,
  received_at_ms INTEGER NOT NULL,
  raw TEXT NOT NULL,
  UNIQUE (kind, record_key, raw)
);
CREATE INDEX records_by_time ON records (kind, subaccount, record_time_ms);
`;

/** Version 5 adds `audit_log`: one row per order action and per stop set or cleared. The code checks every field too (`addAudit`). */
const AUDIT_TABLE = `
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('core','main')),
  kind TEXT NOT NULL CHECK (kind IN ('intent','cancel','lock','unlock','latch','rearm')),
  order_key TEXT,
  ticker TEXT,
  outcome TEXT NOT NULL,
  code TEXT,
  received_at_ms INTEGER NOT NULL
);
CREATE INDEX audit_log_by_time ON audit_log (at_ms);
`;

const TABLE_NAMES = ['meta', 'fills', 'fill_conflicts', 'records', 'order_events', 'audit_log'] as const;
const TABLE_NAMES_V3 = ['meta', 'fills', 'fill_conflicts', 'records', 'order_events'] as const;
const TABLE_NAMES_V2 = ['meta', 'fills', 'fill_conflicts', 'records'] as const;
const TABLE_NAMES_V1 = ['meta', 'fills', 'fill_conflicts'] as const;

const APPEND_ONLY = "SELECT RAISE(ABORT, 'the ledger is append-only');";

/** Every trigger: its name and its definition after `CREATE TRIGGER IF NOT EXISTS <name>`. */
const TRIGGERS: ReadonlyArray<readonly [string, string]> = [
  ['fills_no_update', `BEFORE UPDATE ON fills BEGIN ${APPEND_ONLY} END`],
  ['fills_no_delete', `BEFORE DELETE ON fills BEGIN ${APPEND_ONLY} END`],
  ['fill_conflicts_no_update', `BEFORE UPDATE ON fill_conflicts BEGIN ${APPEND_ONLY} END`],
  ['fill_conflicts_no_delete', `BEFORE DELETE ON fill_conflicts BEGIN ${APPEND_ONLY} END`],
  // REPLACE deletes the old row without firing the DELETE triggers, so an insert over a stored row is stopped here.
  [
    'fills_no_replace',
    `BEFORE INSERT ON fills WHEN EXISTS (SELECT 1 FROM fills WHERE trade_id = NEW.trade_id) BEGIN ${APPEND_ONLY} END`,
  ],
  [
    'fill_conflicts_once',
    'BEFORE INSERT ON fill_conflicts WHEN EXISTS (SELECT 1 FROM fill_conflicts WHERE trade_id = NEW.trade_id AND facts = NEW.facts) BEGIN SELECT RAISE(IGNORE); END',
  ],
  ['records_no_update', `BEFORE UPDATE ON records BEGIN ${APPEND_ONLY} END`],
  ['records_no_delete', `BEFORE DELETE ON records BEGIN ${APPEND_ONLY} END`],
  // A version already kept is ignored, so REPLACE (which deletes the old row without firing DELETE triggers) never gets to delete it.
  // The same for an explicit id: REPLACE over a stored id would delete that row.
  ['records_no_replace_id', `BEFORE INSERT ON records WHEN EXISTS (SELECT 1 FROM records WHERE id = NEW.id) BEGIN ${APPEND_ONLY} END`],
  [
    'records_once',
    'BEFORE INSERT ON records WHEN EXISTS (SELECT 1 FROM records WHERE kind = NEW.kind AND record_key = NEW.record_key AND raw = NEW.raw) BEGIN SELECT RAISE(IGNORE); END',
  ],
  ['order_events_no_update', `BEFORE UPDATE ON order_events BEGIN ${APPEND_ONLY} END`],
  ['order_events_no_delete', `BEFORE DELETE ON order_events BEGIN ${APPEND_ONLY} END`],
  // REPLACE over a stored id, or over an order's commit (the one-commit index), would delete that row.
  ['order_events_no_replace_id', `BEFORE INSERT ON order_events WHEN EXISTS (SELECT 1 FROM order_events WHERE id = NEW.id) BEGIN ${APPEND_ONLY} END`],
  [
    'order_events_commit_once',
    `BEFORE INSERT ON order_events WHEN NEW.kind = 'committed' AND EXISTS (SELECT 1 FROM order_events WHERE order_key = NEW.order_key AND kind = 'committed') BEGIN ${APPEND_ONLY} END`,
  ],
  ['audit_log_no_update', `BEFORE UPDATE ON audit_log BEGIN ${APPEND_ONLY} END`],
  ['audit_log_no_delete', `BEFORE DELETE ON audit_log BEGIN ${APPEND_ONLY} END`],
  // REPLACE over a stored id would delete that row without firing the DELETE trigger.
  ['audit_log_no_replace_id', `BEFORE INSERT ON audit_log WHEN EXISTS (SELECT 1 FROM audit_log WHERE id = NEW.id) BEGIN ${APPEND_ONLY} END`],
];

const UNREADABLE = 'the ledger file could not be read';

/** The `meta` key of the fill catch-up's mark (step 10a): the file's own setting, not a row of the owner's. */
const FILL_MARK_KEY = 'fill_catchup_mark_ms';

function createTrigger(db: DatabaseSync, name: string, definition: string): void {
  db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} ${definition}`);
}

function namesOf(db: DatabaseSync, type: 'table' | 'trigger'): Set<string> {
  const rows = db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all(type) as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

/** UTC `yyyymmddThhmmssZ`. */
function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

const BACKUP_FAILED = 'the ledger file could not be backed up before its update';

function countRows(db: DatabaseSync, table: 'fills' | 'fill_conflicts' | 'records' | 'order_events' | 'audit_log'): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number | bigint }).n);
}

/** The copy opens read-only, passes `quick_check` and holds as many fills and conflicts (and, `withRecords`, records) as the live file. */
function backupIsGood(db: DatabaseSync, target: string, withRecords = false): boolean {
  let copy: DatabaseSync | undefined;
  try {
    copy = new DatabaseSync(target, { readOnly: true });
    const rows = copy.prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
    if (rows.length !== 1 || rows[0]?.quick_check !== 'ok') return false;
    if (withRecords && countRows(copy, 'records') !== countRows(db, 'records')) return false;
    if (withRecords && namesOf(db, 'table').has('order_events') && countRows(copy, 'order_events') !== countRows(db, 'order_events')) return false;
    if (withRecords && namesOf(db, 'table').has('audit_log') && countRows(copy, 'audit_log') !== countRows(db, 'audit_log')) return false;
    return countRows(copy, 'fills') === countRows(db, 'fills') && countRows(copy, 'fill_conflicts') === countRows(db, 'fill_conflicts');
  } catch {
    return false;
  } finally {
    try {
      copy?.close();
    } catch {
      // already closed
    }
  }
}

/**
 * A consistent copy of the open ledger file (`VACUUM INTO`), made before the file's schema is changed, in `ledger-backups` beside it.
 * The target is created exclusively first (`VACUUM INTO` writes into an existing empty file), so a name already taken is refused and
 * nothing of another's is deleted; only a file this call made is ever removed. The copy is checked before it counts. Throws a fixed
 * phrase and changes nothing in the ledger if the copy can't be made or fails its check. Returns the backup's path.
 */
function backUpBeforeUpdate(db: DatabaseSync, file: string, fromVersion: number, toVersion: number): string {
  const folder = path.join(path.dirname(file), BACKUP_FOLDER);
  const target = path.join(folder, `ledger-v${fromVersion}-before-v${toVersion}-${stamp(new Date())}.db`);
  let created = false;
  try {
    mkdirSync(folder, { recursive: true });
    closeSync(openSync(target, 'wx'));
    created = true;
    db.prepare('VACUUM INTO ?').run(target);
    const fd = openSync(target, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!backupIsGood(db, target, fromVersion >= 2)) throw new Error('bad copy');
  } catch {
    if (created) {
      try {
        unlinkSync(target);
      } catch {
        // nothing to remove
      }
    }
    throw new Error(BACKUP_FAILED);
  }
  return target;
}

/** Deletes the oldest backups, keeping the newest {@link BACKUPS_KEPT} (`keep`, the one just made, always among them). A delete that fails is ignored. */
function pruneBackups(file: string, keep: string): void {
  const folder = path.join(path.dirname(file), BACKUP_FOLDER);
  try {
    const older = readdirSync(folder)
      .filter((n) => /^ledger-.*-before-.*\.db$/.test(n) && path.join(folder, n) !== keep)
      .map((n) => {
        let time = 0;
        try {
          time = statSync(path.join(folder, n)).mtimeMs;
        } catch {
          // an unreadable entry counts as the oldest
        }
        return { n, time };
      })
      .sort((a, b) => b.time - a.time || (a.n < b.n ? 1 : a.n > b.n ? -1 : 0));
    for (const { n } of older.slice(BACKUPS_KEPT - 1)) {
      try {
        unlinkSync(path.join(folder, n));
      } catch {
        // a delete that fails is ignored
      }
    }
  } catch {
    // the folder can't be listed: the backup is made, which is what matters
  }
}

const DAILY_BACKUP = /^ledger-daily-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.db$/;
const DAILY_PARTIAL = /^ledger-daily-\d{8}T\d{6}Z\.db\.partial$/;
const DAY_MS = 86_400_000;
/** The last instant a four-digit year can name: a later time has no name `DAILY_BACKUP` can read. */
const MAX_DAILY_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const DAILY_FAILED = 'the ledger file could not be backed up';

/** The time (UTC, to the second) a daily backup's name carries, or undefined for any other name (one whose fields are out of range included). */
function dailyStampMs(name: string): number | undefined {
  const m = DAILY_BACKUP.exec(name);
  if (m === null) return undefined;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return Number.isFinite(t) && `ledger-daily-${stamp(new Date(t))}.db` === name ? t : undefined;
}

/**
 * The daily backup (step 6c; KaDesk's decision 21 point 4). Nothing is done when a daily backup's name carries a time in the 24 hours up to
 * `nowMs` (a name with a later time, left by a clock that has since gone back, doesn't count). Otherwise leftover `.partial` files of
 * earlier tries are deleted, and a consistent copy (`VACUUM INTO`) is made into `ledger-daily-<UTC stamp of nowMs>.db.partial`, created
 * exclusively, flushed to disk and checked (read-only: the quick check, and as many fills, kept copies and records as the live file), then
 * renamed to `ledger-daily-<stamp>.db`, a name that must still be free (the due check above means it is). A copy cut short (the worker
 * stopped part-way) is therefore never taken for a backup. Only then are the oldest daily backups deleted ({@link pruneDailyBackups}).
 * Migration backups (`ledger-v<n>-before-v<m>-...`) are never touched here. Throws a fixed phrase if the copy can't be made, checked or
 * named, after deleting the `.partial` it made (and nothing else).
 */
function backUpDailyCopy(db: DatabaseSync, file: string, nowMs: number): DailyBackupResult {
  if (typeof nowMs !== 'number' || !Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > MAX_DAILY_MS) {
    throw new Error('a request could not be read');
  }
  const folder = path.join(path.dirname(file), BACKUP_FOLDER);
  let names: string[];
  try {
    names = existsSync(folder) ? readdirSync(folder) : [];
  } catch {
    throw new Error(DAILY_FAILED);
  }
  for (const n of names) {
    const t = dailyStampMs(n);
    if (t !== undefined && t > nowMs - DAY_MS && t <= nowMs) return 'not-due';
  }
  for (const n of names) {
    if (!DAILY_PARTIAL.test(n)) continue;
    try {
      unlinkSync(path.join(folder, n));
    } catch {
      // left for the next try; its name differs from this one's
    }
  }
  const name = `ledger-daily-${stamp(new Date(nowMs))}.db`;
  const target = path.join(folder, name);
  const partial = `${target}.partial`;
  let created = false;
  try {
    mkdirSync(folder, { recursive: true });
    closeSync(openSync(partial, 'wx'));
    created = true;
    db.prepare('VACUUM INTO ?').run(partial);
    const fd = openSync(partial, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!backupIsGood(db, partial, true)) throw new Error('bad copy');
    if (existsSync(target)) throw new Error('name taken'); // a rename would replace it
    renameSync(partial, target);
  } catch {
    if (created) {
      try {
        unlinkSync(partial);
      } catch {
        // nothing to remove (renamed, or never written)
      }
    }
    throw new Error(DAILY_FAILED);
  }
  return pruneDailyBackups(db, folder, name, nowMs) ? 'made-kept' : 'made';
}

/**
 * A fill's facts, as the ledger compares two copies of one (`differences`): the required ones exactly, the time to the second, and each
 * optional one only when the backup's copy has it (a copy the live file holds with more facts still holds the backup's). The source,
 * the receipt time and the raw text are not facts.
 */
const FILL_FACTS_READ = 'trade_id, order_id, ticker, is_taker, outcome_side, yes_price, count, fee, ts_ms, client_order_id, book_side, purchased_side, action, post_position, subaccount, exchange_index';
const FILL_FACTS_MATCH = `l.trade_id = :trade_id AND l.order_id = :order_id AND l.ticker = :ticker AND l.is_taker = :is_taker
  AND l.outcome_side = :outcome_side AND l.yes_price = :yes_price AND l.count = :count AND l.fee = :fee AND l.ts_ms / 1000 = CAST(:ts_ms AS INTEGER) / 1000
  AND (:client_order_id IS NULL OR l.client_order_id = :client_order_id) AND (:book_side IS NULL OR l.book_side = :book_side)
  AND (:purchased_side IS NULL OR l.purchased_side = :purchased_side) AND (:action IS NULL OR l.action = :action)
  AND (:post_position IS NULL OR l.post_position = :post_position) AND (:subaccount IS NULL OR l.subaccount = :subaccount)
  AND (:exchange_index IS NULL OR l.exchange_index = :exchange_index)`;
/** A fill (from either of a backup's fill tables) is held when the live file has a copy with its facts, in either of its own. */
const FILL_FIND = `SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM fills l WHERE ${FILL_FACTS_MATCH})
  OR EXISTS (SELECT 1 FROM fill_conflicts l WHERE ${FILL_FACTS_MATCH})`;

/**
 * How a backup's rows are looked for in the live file before the backup is deleted (KaDesk's decision 24 point 1): each table, the columns read
 * from the backup (from the table itself, `NOT INDEXED`, so a damaged index can't hide a row), and the query that finds such a row in the
 * live file, bound by the column names. A fill or a kept copy is held by its facts; a record by its kind, key and text (its receipt time
 * isn't part of it). Every table of the ledger but `meta` and `sqlite_sequence` must be here; a backup with a table that isn't is kept,
 * since it can't be told.
 */
export const HELD_CHECKS: ReadonlyArray<readonly [table: string, read: string, find: string]> = [
  ['fills', `SELECT ${FILL_FACTS_READ} FROM fills NOT INDEXED`, FILL_FIND],
  ['fill_conflicts', `SELECT ${FILL_FACTS_READ} FROM fill_conflicts NOT INDEXED`, FILL_FIND],
  [
    'records',
    'SELECT kind, record_key, raw FROM records NOT INDEXED',
    'SELECT 1 AS found FROM records WHERE kind = :kind AND record_key = :record_key AND raw = :raw',
  ],
  [
    'order_events',
    'SELECT order_key, kind, at_ms, source, subaccount, ticker, event_ticker, book_side, yes_price, count, immediate_close, max_cost, max_fee, local_date, order_id, code FROM order_events NOT INDEXED',
    `SELECT 1 AS found FROM order_events WHERE order_key = :order_key AND kind = :kind AND at_ms = CAST(:at_ms AS INTEGER)
      AND source IS :source AND subaccount IS :subaccount AND ticker IS :ticker AND event_ticker IS :event_ticker AND book_side IS :book_side
      AND yes_price IS :yes_price AND count IS :count AND immediate_close IS :immediate_close AND max_cost IS :max_cost AND max_fee IS :max_fee
      AND local_date IS :local_date AND order_id IS :order_id AND code IS :code`,
  ],
  // An audit row is held by every field the caller gave (its id and its receipt time are the store's own).
  [
    'audit_log',
    'SELECT at_ms, source, kind, order_key, ticker, outcome, code FROM audit_log NOT INDEXED',
    `SELECT 1 AS found FROM audit_log WHERE at_ms = CAST(:at_ms AS INTEGER) AND source = :source AND kind = :kind AND order_key IS :order_key
      AND ticker IS :ticker AND outcome = :outcome AND code IS :code`,
  ],
];
/** The tables that hold nothing of the owner's to lose: the file's own settings, and SQLite's counters. */
const NOT_HELD = new Set(['meta', 'sqlite_sequence']);

/**
 * True when the live file holds every row of the backup at `target`: each fill by its trade ID, each kept copy by its trade ID and
 * facts, each record by its kind, key and text. False when it lacks any, when the backup has a table {@link HELD_CHECKS} doesn't
 * cover, or when the backup can't be opened or read: it can't be told, so it is kept.
 */
function liveHoldsAllOf(db: DatabaseSync, target: string): boolean {
  let copy: DatabaseSync | undefined;
  try {
    copy = new DatabaseSync(target, { readOnly: true });
    const tables = namesOf(copy, 'table');
    for (const t of tables) if (!NOT_HELD.has(t) && !HELD_CHECKS.some(([name]) => name === t)) return false;
    for (const [table, read, find] of HELD_CHECKS) {
      if (!tables.has(table)) continue;
      const lookup = db.prepare(find);
      for (const row of copy.prepare(read).iterate()) {
        if (lookup.get(row as Record<string, SQLInputValue>) === undefined) return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      copy?.close();
    } catch {
      // already closed
    }
  }
}

/**
 * Deletes the oldest daily backups, keeping `keep` (the one just made) and the newest others by the time in their names,
 * {@link BACKUPS_KEPT} in all. A name whose time is later than `nowMs` (made while the clock ran ahead) ranks as older than every
 * other, so a clock fault never crowds out the real history. Only names of the daily form count. A backup beyond those is deleted only
 * when the live file holds every row of it ({@link liveHoldsAllOf}); otherwise it is kept (KaDesk's decision 24 point 1). The newest others are
 * checked too, though never deleted, so a file that lacks their rows is told from the first day. A delete that fails is ignored.
 * Returns true when any other backup holds a row the live file lacks (or can't be read), or when the folder can't be listed (then
 * nothing is deleted).
 */
function pruneDailyBackups(db: DatabaseSync, folder: string, keep: string, nowMs: number): boolean {
  let others: Array<{ n: string; t: number }>;
  try {
    others = readdirSync(folder)
      .map((n) => ({ n, t: dailyStampMs(n) }))
      .filter((e): e is { n: string; t: number } => e.t !== undefined && e.n !== keep)
      .sort((a, b) => {
        const aAhead = a.t > nowMs;
        const bAhead = b.t > nowMs;
        if (aAhead !== bAhead) return aAhead ? 1 : -1;
        return b.t - a.t;
      });
  } catch {
    return true; // the folder can't be listed: nothing is deleted, and it can't be told what the backups hold
  }
  let kept = false;
  others.forEach(({ n }, i) => {
    const target = path.join(folder, n);
    if (!liveHoldsAllOf(db, target)) {
      kept = true;
      return;
    }
    if (i < BACKUPS_KEPT - 1) return; // among the newest: checked, never deleted
    try {
      unlinkSync(target);
    } catch {
      // a delete that fails is ignored
    }
  });
  return kept;
}

function inTransaction(db: DatabaseSync, work: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    work();
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // already rolled back
    }
    throw err;
  }
}

const COLUMN_LIST =
  'trade_id, environment, subaccount, order_id, client_order_id, ticker, is_taker, outcome_side, book_side, purchased_side, action, yes_price, count, fee, post_position, ts_ms, exchange_index, source, received_at_ms, raw';

/** The SQL values of a fill, in `COLUMN_LIST` order. */
type Row = Record<string, unknown>;

type Optional = string | number | null;

/** Required facts, in the fixed order `differs` names them. */
const REQUIRED_FACTS = ['orderId', 'ticker', 'isTaker', 'outcomeSide', 'yesPrice', 'count', 'fee', 'tsMs'] as const;
/** Optional facts: compared when both copies have them; one the kept copy lacks and the new one has is an addition. */
const OPTIONAL_FACTS = ['clientOrderId', 'bookSide', 'purchasedSide', 'action', 'postPosition', 'subaccount', 'exchangeIndex'] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bad(): never {
  throw new Error(BAD_FILL);
}

function reqString(o: Record<string, unknown>, key: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_TEXT) bad();
  return v;
}

function reqInt(o: Record<string, unknown>, key: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) bad();
  return v;
}

function optString(o: Record<string, unknown>, key: string, allowed?: readonly string[]): string | null {
  const v = o[key];
  if (v === undefined) return null;
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_TEXT) bad();
  if (allowed !== undefined && !allowed.includes(v)) bad();
  return v;
}

function optInt(o: Record<string, unknown>, key: string): number | null {
  const v = o[key];
  if (v === undefined) return null;
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) bad();
  return v;
}

interface Checked {
  source: FillSource;
  receivedAtMs: number;
  raw: string;
  fill: PrivateFill;
  /** The columns, by name, as bound. */
  cols: Row;
}

/** Checks a whole input and reads it into its columns. Throws `a fill could not be read` for anything malformed. */
function check(input: unknown): Checked {
  if (!isObject(input)) bad();
  const source = input['source'];
  if (source !== 'feed' && source !== 'rest') bad();
  const receivedAtMs = input['receivedAtMs'];
  if (typeof receivedAtMs !== 'number' || !Number.isSafeInteger(receivedAtMs)) bad();
  const raw = input['raw'];
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RAW) bad();
  const f = input['fill'];
  if (!isObject(f)) bad();

  const tradeId = reqString(f, 'tradeId');
  const orderId = reqString(f, 'orderId');
  const ticker = reqString(f, 'ticker');
  const isTaker = f['isTaker'];
  if (typeof isTaker !== 'boolean') bad();
  const outcomeSide = f['outcomeSide'];
  if (outcomeSide !== 'yes' && outcomeSide !== 'no') bad();
  const yesPrice = reqInt(f, 'yesPrice');
  const count = reqInt(f, 'count');
  const fee = reqInt(f, 'fee');
  const tsMs = reqInt(f, 'tsMs');
  if (count <= 0 || yesPrice < 0 || yesPrice > MAX_PRICE || fee < 0) bad();

  const clientOrderId = optString(f, 'clientOrderId');
  const bookSide = optString(f, 'bookSide', ['bid', 'ask']);
  const purchasedSide = optString(f, 'purchasedSide', ['yes', 'no']);
  const action = optString(f, 'action');
  const postPosition = optInt(f, 'postPosition');
  const subaccount = optInt(f, 'subaccount');
  const exchangeIndex = optInt(f, 'exchangeIndex');

  const fill: PrivateFill = { tradeId, orderId, ticker, isTaker, outcomeSide, yesPrice, count, fee, tsMs };
  if (clientOrderId !== null) fill.clientOrderId = clientOrderId;
  if (bookSide !== null) fill.bookSide = bookSide as 'bid' | 'ask';
  if (purchasedSide !== null) fill.purchasedSide = purchasedSide as 'yes' | 'no';
  if (action !== null) fill.action = action;
  if (postPosition !== null) fill.postPosition = postPosition;
  if (subaccount !== null) fill.subaccount = subaccount;
  if (exchangeIndex !== null) fill.exchangeIndex = exchangeIndex;

  const cols: Row = {
    trade_id: tradeId,
    subaccount,
    order_id: orderId,
    client_order_id: clientOrderId,
    ticker,
    is_taker: isTaker ? 1 : 0,
    outcome_side: outcomeSide,
    book_side: bookSide,
    purchased_side: purchasedSide,
    action,
    yes_price: yesPrice,
    count,
    fee,
    post_position: postPosition,
    ts_ms: tsMs,
    exchange_index: exchangeIndex,
    source,
    received_at_ms: receivedAtMs,
    raw,
  };
  return { source, receivedAtMs, raw, fill, cols };
}

/** The canonical string of all a fill's fields (the time to the second), with `null` for a field not sent. */
function canonicalFacts(f: PrivateFill): string {
  return JSON.stringify([
    f.tradeId,
    f.orderId,
    f.clientOrderId ?? null,
    f.ticker,
    f.isTaker,
    f.outcomeSide,
    f.bookSide ?? null,
    f.purchasedSide ?? null,
    f.action ?? null,
    f.yesPrice,
    f.count,
    f.fee,
    f.postPosition ?? null,
    Math.floor(f.tsMs / 1000),
    f.subaccount ?? null,
    f.exchangeIndex ?? null,
  ]);
}

/** Reads a stored row back into a fill (an optional field that is NULL is left out). */
function rowToFill(r: Row): PrivateFill {
  const fill: PrivateFill = {
    tradeId: r['trade_id'] as string,
    orderId: r['order_id'] as string,
    ticker: r['ticker'] as string,
    isTaker: r['is_taker'] === 1,
    outcomeSide: r['outcome_side'] as 'yes' | 'no',
    yesPrice: r['yes_price'] as number,
    count: r['count'] as number,
    fee: r['fee'] as number,
    tsMs: r['ts_ms'] as number,
  };
  if (r['client_order_id'] !== null) fill.clientOrderId = r['client_order_id'] as string;
  if (r['book_side'] !== null) fill.bookSide = r['book_side'] as 'bid' | 'ask';
  if (r['purchased_side'] !== null) fill.purchasedSide = r['purchased_side'] as 'yes' | 'no';
  if (r['action'] !== null) fill.action = r['action'] as string;
  if (r['post_position'] !== null) fill.postPosition = r['post_position'] as number;
  if (r['subaccount'] !== null) fill.subaccount = r['subaccount'] as number;
  if (r['exchange_index'] !== null) fill.exchangeIndex = r['exchange_index'] as number;
  return fill;
}

/**
 * The names of the facts that differ between the kept copy and a new one, in the fixed order (required, then optional), and the names
 * of the optional facts the new copy has and the kept one lacks.
 */
function differences(kept: PrivateFill, incoming: PrivateFill): { differs: string[]; adds: string[] } {
  const out: string[] = [];
  const adds: string[] = [];
  for (const name of REQUIRED_FACTS) {
    const a = kept[name];
    const b = incoming[name];
    const same = name === 'tsMs' ? Math.floor(kept.tsMs / 1000) === Math.floor(incoming.tsMs / 1000) : a === b;
    if (!same) out.push(name);
  }
  for (const name of OPTIONAL_FACTS) {
    const a = kept[name];
    const b = incoming[name];
    if (a !== undefined && b !== undefined && a !== b) out.push(name);
    if (a === undefined && b !== undefined) adds.push(name);
  }
  return { differs: out, adds };
}

interface CheckedRecord {
  kind: RecordKind;
  key: string;
  subaccount: number | null;
  recordTimeMs: number | null;
  receivedAtMs: number;
  raw: string;
}

/** Checks a whole record input before anything is written. Throws `a record could not be read` for anything malformed. */
function checkRecord(input: unknown): CheckedRecord {
  const fail = (): never => {
    throw new Error(BAD_RECORD);
  };
  if (!isObject(input)) return fail();
  const kind = input['kind'];
  if (typeof kind !== 'string' || !(RECORD_KINDS as readonly string[]).includes(kind)) return fail();
  const key = input['key'];
  if (typeof key !== 'string' || key.length < 1 || key.length > MAX_KEY) return fail();
  const subaccount = input['subaccount'];
  if (subaccount !== undefined && (typeof subaccount !== 'number' || !Number.isInteger(subaccount) || subaccount < 0 || subaccount > MAX_SUBACCOUNT)) return fail();
  const recordTimeMs = input['recordTimeMs'];
  if (recordTimeMs !== undefined && (typeof recordTimeMs !== 'number' || !Number.isSafeInteger(recordTimeMs) || recordTimeMs < 0)) return fail();
  const receivedAtMs = input['receivedAtMs'];
  if (typeof receivedAtMs !== 'number' || !Number.isSafeInteger(receivedAtMs)) return fail();
  const raw = input['raw'];
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > MAX_RAW) return fail();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail();
  }
  if (!isObject(parsed)) return fail();
  return {
    kind: kind as RecordKind,
    key,
    subaccount: subaccount === undefined ? null : subaccount,
    recordTimeMs: recordTimeMs === undefined ? null : recordTimeMs,
    receivedAtMs,
    raw,
  };
}

const BAD_AUDIT = 'an audit row could not be read';
const AUDIT_SOURCES: readonly AuditSource[] = ['core', 'main'];
const AUDIT_KINDS: readonly AuditKind[] = ['intent', 'cancel', 'lock', 'unlock', 'latch', 'rearm'];
/** A ticker as the order rows check it: 1 to 200 characters, no control character. */
const AUDIT_TICKER = /^[^\p{Cc}]{1,200}$/u;
const AUDIT_OUTCOME = /^[a-z-]{1,40}$/;
const AUDIT_CODE = /^[a-z0-9_-]{1,80}$/;

interface CheckedAudit {
  atMs: number;
  source: AuditSource;
  kind: AuditKind;
  orderKey: string | null;
  ticker: string | null;
  outcome: string;
  code: string | null;
}

/** Checks a whole audit input before anything is written. Throws `an audit row could not be read` for anything malformed. */
function checkAudit(input: unknown): CheckedAudit {
  const fail = (): never => {
    throw new Error(BAD_AUDIT);
  };
  if (!isObject(input)) return fail();
  const { atMs, source, kind, orderKey, ticker, outcome, code } = input;
  if (typeof atMs !== 'number' || !Number.isSafeInteger(atMs) || atMs < 0) return fail();
  if (typeof source !== 'string' || !(AUDIT_SOURCES as readonly string[]).includes(source)) return fail();
  if (typeof kind !== 'string' || !(AUDIT_KINDS as readonly string[]).includes(kind)) return fail();
  // The core's rows are the order actions and main's are the owner's stops; no other pairing is written.
  if (source === 'core' ? kind !== 'intent' && kind !== 'cancel' : kind === 'intent' || kind === 'cancel') return fail();
  // An order's key and a ticker go only on an intent or a cancel.
  const ofOrder = kind === 'intent' || kind === 'cancel';
  if (orderKey !== undefined && (typeof orderKey !== 'string' || !LOWER_UUID.test(orderKey) || !ofOrder)) return fail();
  if (ticker !== undefined && (typeof ticker !== 'string' || !AUDIT_TICKER.test(ticker) || !ofOrder)) return fail();
  if (typeof outcome !== 'string' || !AUDIT_OUTCOME.test(outcome)) return fail();
  if (code !== undefined && (typeof code !== 'string' || !AUDIT_CODE.test(code))) return fail();
  return {
    atMs,
    source: source as AuditSource,
    kind: kind as AuditKind,
    orderKey: orderKey === undefined ? null : orderKey,
    ticker: ticker === undefined ? null : ticker,
    outcome,
    code: code === undefined ? null : code,
  };
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}

export class LedgerStore implements LedgerApi {
  private closed = false;

  private constructor(
    private readonly db: DatabaseSync,
    private readonly environment: LedgerEnvironment,
    private readonly file: string,
  ) {}

  /**
   * Opens the ledger file (making its folder, and the schema if the file is new). Refuses a file of any environment but production and a file
   * from a newer improvedbroccoli; the database is closed before either throws.
   */
  static open(file: string, environment: LedgerEnvironment): LedgerStore {
    if (environment !== 'production') throw new Error('the ledger environment is not known');
    mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const hasMeta = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined;
      if (hasMeta) {
        const read = (key: string): string | undefined => {
          const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
          return row?.value;
        };
        const version = Number(read('schema_version'));
        if (!Number.isSafeInteger(version) || version < 1) throw new Error(UNREADABLE);
        if (version > SCHEMA_VERSION) throw new Error('the ledger file is newer than this improvedbroccoli');
        const recorded = read('environment');
        // an older file may say 'demo' (the SQL check still admits it): it is refused, as is anything else that isn't production
        if (recorded !== 'demo' && recorded !== 'production') throw new Error(UNREADABLE);
        if (recorded !== environment) throw new Error('the ledger file belongs to the other environment');
        const tables = namesOf(db, 'table');
        const expected = version >= 5 ? TABLE_NAMES : version >= 3 ? TABLE_NAMES_V3 : version === 2 ? TABLE_NAMES_V2 : TABLE_NAMES_V1;
        if (!expected.every((t) => tables.has(t))) throw new Error(UNREADABLE);
      } else {
        const others = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' LIMIT 1").get();
        if (others !== undefined) throw new Error(UNREADABLE);
      }
      const mode = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode: string };
      if (String(mode.journal_mode).toLowerCase() !== 'wal') throw new Error('the ledger could not use write-ahead logging');
      db.exec('PRAGMA synchronous = FULL');
      if (!hasMeta) {
        inTransaction(db, () => {
          // Another opener may have made the schema between the check and the lock; then there is nothing to make.
          const made = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== undefined;
          if (!made) {
            db.exec(TABLES_V1);
            db.exec(TABLES_V2);
            db.exec(ORDER_TABLES);
            db.exec(AUDIT_TABLE);
            for (const [name, definition] of TRIGGERS) createTrigger(db, name, definition);
            const put = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
            put.run('schema_version', String(SCHEMA_VERSION));
            put.run('environment', environment);
          }
        });
        const recorded = db.prepare("SELECT value FROM meta WHERE key = 'environment'").get() as { value: string } | undefined;
        if (recorded?.value !== environment) throw new Error('the ledger file belongs to the other environment');
      } else {
        const stored = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string };
        if (Number(stored.value) < SCHEMA_VERSION) LedgerStore.migrate(db, file, Number(stored.value));
        // A file made by an earlier build can lack a trigger: make it, in one transaction.
        const present = namesOf(db, 'trigger');
        const missing = TRIGGERS.filter(([name]) => !present.has(name));
        if (missing.length > 0) {
          try {
            inTransaction(db, () => {
              for (const [name, definition] of missing) createTrigger(db, name, definition);
            });
          } catch {
            throw new Error(UNREADABLE);
          }
        }
        // A version 3 file made before the lookup by order ID (step 7b) gains its index, and one made before amended rows (step 7b-iii) the lookup of them by date.
        try {
          db.exec(ORDER_ID_INDEX);
          db.exec(AMENDED_DATE_INDEX);
        } catch {
          throw new Error(UNREADABLE);
        }
      }
      const triggers = namesOf(db, 'trigger');
      const tables = namesOf(db, 'table');
      if (!TRIGGERS.every(([name]) => triggers.has(name)) || !TABLE_NAMES.every((t) => tables.has(t))) throw new Error(UNREADABLE);
      return new LedgerStore(db, environment, file);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  /**
   * An earlier version (1, 2, 3 or 4) to the current one: a backup of the file first (nothing is changed if it can't be made), then one
   * transaction that makes what the file lacks (version 2's `records`, version 3's `order_events`, version 5's `audit_log`, their indexes
   * and every trigger) and sets the version (version 4 adds no table). A failure rolls back: the file stays at its version, the backup stays.
   */
  private static migrate(db: DatabaseSync, file: string, from: number): void {
    // Another opener may have updated the file since the caller read the version: then there is no backup and nothing to do.
    const current = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
    if (Number(current?.value) !== from) return;
    const backup = backUpBeforeUpdate(db, file, from, SCHEMA_VERSION);
    try {
      inTransaction(db, () => {
        // Another opener may have updated the file between the check and the lock.
        const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string };
        if (Number(row.value) !== from) return;
        if (from < 2) db.exec(TABLES_V2);
        if (from < 3) db.exec(ORDER_TABLES);
        if (from < 5) db.exec(AUDIT_TABLE);
        for (const [name, definition] of TRIGGERS) createTrigger(db, name, definition);
        db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION));
      });
    } catch {
      throw new Error('the ledger file could not be updated');
    }
    pruneBackups(file, backup);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** The connection's journal mode and `synchronous` level (2 is FULL). */
  pragmas(): { journalMode: string; synchronous: number } {
    const j = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    const s = this.db.prepare('PRAGMA synchronous').get() as { synchronous: number };
    return { journalMode: String(j.journal_mode), synchronous: Number(s.synchronous) };
  }

  addFill(input: LedgerFillInput): AddFillResult {
    const c = check(input);
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.addChecked(c);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // SQLite already rolled the transaction back
      }
      throw err;
    }
  }

  private addChecked(c: Checked): AddFillResult {
    const db = this.db;
    const tradeId = c.fill.tradeId;
    const kept = db.prepare(`SELECT ${COLUMN_LIST} FROM fills WHERE trade_id = ?`).get(tradeId) as Row | undefined;
    const values = (cols: Row): Optional[] => [
      cols['trade_id'] as string,
      this.environment,
      cols['subaccount'] as Optional,
      cols['order_id'] as string,
      cols['client_order_id'] as Optional,
      cols['ticker'] as string,
      cols['is_taker'] as number,
      cols['outcome_side'] as string,
      cols['book_side'] as Optional,
      cols['purchased_side'] as Optional,
      cols['action'] as Optional,
      cols['yes_price'] as number,
      cols['count'] as number,
      cols['fee'] as number,
      cols['post_position'] as Optional,
      cols['ts_ms'] as number,
      cols['exchange_index'] as Optional,
      cols['source'] as string,
      cols['received_at_ms'] as number,
      cols['raw'] as string,
    ];
    if (kept === undefined) {
      db.prepare(`INSERT INTO fills (${COLUMN_LIST}) VALUES (${placeholders(20)})`).run(...values(c.cols));
      return 'added';
    }
    const { differs, adds } = differences(rowToFill(kept), c.fill);
    if (differs.length === 0 && adds.length === 0) return 'repeat';
    const isConflict = differs.length > 0;
    const label = isConflict ? differs.join(',') : `adds:${adds.join(',')}`;
    const info = db
      .prepare(
        `INSERT INTO fill_conflicts (${COLUMN_LIST}, differs, facts) VALUES (${placeholders(22)}) ON CONFLICT (trade_id, facts) DO NOTHING`,
      )
      .run(...values(c.cols), label, canonicalFacts(c.fill));
    if (Number(info.changes) === 0) return 'repeat';
    return isConflict ? 'conflict' : 'extra';
  }

  /** The subaccounts the fills name, kept copies beside them included, ascending (a fill naming none is the primary account, 0); always includes 0. */
  fillSubaccounts(): number[] {
    const rows = this.db
      .prepare('SELECT COALESCE(subaccount, 0) AS s FROM fills UNION SELECT COALESCE(subaccount, 0) AS s FROM fill_conflicts ORDER BY s')
      .all() as Array<{ s: number }>;
    const out = rows.map((r) => Number(r.s));
    if (!out.includes(0)) out.unshift(0);
    return out;
  }

  /**
   * The fills with `ts_ms` at or after `fromMs`, oldest first (then by trade ID). A fill's subaccount is its own; else the one a kept copy
   * beside it adds (an `extra` of the same trade ID whose `differs` names `subaccount`, the earliest such); else the primary account, 0.
   */
  fillsSince(fromMs: number): FillBrief[] {
    if (typeof fromMs !== 'number' || !Number.isSafeInteger(fromMs)) throw new Error('a request could not be read');
    const rows = this.db
      .prepare(
        `SELECT f.trade_id, f.ticker, f.ts_ms, COALESCE(f.subaccount,
           (SELECT c.subaccount FROM fill_conflicts c
             WHERE c.trade_id = f.trade_id AND c.subaccount IS NOT NULL AND substr(c.differs, 1, 5) = 'adds:'
               AND instr(',' || substr(c.differs, 6) || ',', ',subaccount,') > 0
             ORDER BY c.id LIMIT 1), 0) AS s
         FROM fills f WHERE f.ts_ms >= ? ORDER BY f.ts_ms, f.trade_id`,
      )
      .all(fromMs) as Row[];
    return rows.map((r) => ({
      tradeId: r['trade_id'] as string,
      ticker: r['ticker'] as string,
      subaccount: Number(r['s']),
      tsMs: Number(r['ts_ms']),
    }));
  }

  /**
   * The NEWEST `limit` fills of one market and one account (`subaccount`) with `ts_ms` at or after `fromMs`, returned oldest first (then by
   * trade ID): the page's chart markers. A fill's account is its own, else the one a kept copy beside it adds, else 0 (as `fillsSince`).
   * A read only (the columns of a fill, not its raw text); the kept copies beside a fill (`fill_conflicts`) are not read as fills.
   */
  marketFills(ticker: string, fromMs: number, limit: number, subaccount: number): PrivateFill[] {
    if (typeof ticker !== 'string' || ticker === '' || ticker.length > MAX_TEXT) throw new Error(BAD_REQUEST);
    if (typeof fromMs !== 'number' || !Number.isSafeInteger(fromMs)) throw new Error(BAD_REQUEST);
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new Error(BAD_REQUEST);
    if (typeof subaccount !== 'number' || !Number.isInteger(subaccount) || subaccount < 0 || subaccount > MAX_SUBACCOUNT) throw new Error(BAD_REQUEST);
    const rows = this.db
      .prepare(
        `SELECT ${FILL_FACTS_READ} FROM (
           SELECT ${FILL_FACTS_READ} FROM fills f
           WHERE f.ticker = ? AND f.ts_ms >= ? AND COALESCE(f.subaccount,
             (SELECT c.subaccount FROM fill_conflicts c
               WHERE c.trade_id = f.trade_id AND c.subaccount IS NOT NULL AND substr(c.differs, 1, 5) = 'adds:'
                 AND instr(',' || substr(c.differs, 6) || ',', ',subaccount,') > 0
               ORDER BY c.id LIMIT 1), 0) = ?
           ORDER BY f.ts_ms DESC, f.trade_id DESC LIMIT ?)
         ORDER BY ts_ms, trade_id`,
      )
      .all(ticker, fromMs, subaccount, limit) as Row[];
    return rows.map(rowToFill);
  }

  /**
   * Everything the ledger export needs (Kenning's decision 66): every fill, every subaccount, oldest first (by time, then trade ID), each with its subaccount
   * resolved as `marketFills` does (its own, else the one a kept copy beside it adds, else 0) and its action resolved the same way (its own, else
   * the one a kept "adds:" copy carries, else none: a fill stored from REST and then seen on the feed keeps the feed's action only in that copy);
   * and the latest version of every account record (any kind), the one with the latest receipt time among a record's kept versions (then the
   * highest id). One pass over each table, the columns of a fill rather than its raw text; the kept copies beside a fill are not read as fills.
   * Only production rows (the ledger holds no other, but a demo row never enters an export). Writes nothing.
   */
  exportSource(): { fills: PrivateFill[]; records: ExportRecord[] } {
    const fillRows = this.db
      .prepare(
        `SELECT ${FILL_FACTS_READ}, COALESCE(f.subaccount,
           (SELECT c.subaccount FROM fill_conflicts c
             WHERE c.trade_id = f.trade_id AND c.subaccount IS NOT NULL AND substr(c.differs, 1, 5) = 'adds:'
               AND instr(',' || substr(c.differs, 6) || ',', ',subaccount,') > 0
             ORDER BY c.id LIMIT 1), 0) AS resolved,
           COALESCE(f.action,
           (SELECT c.action FROM fill_conflicts c
             WHERE c.trade_id = f.trade_id AND c.action IS NOT NULL AND substr(c.differs, 1, 5) = 'adds:'
               AND instr(',' || substr(c.differs, 6) || ',', ',action,') > 0
             ORDER BY c.id LIMIT 1)) AS resolved_action
         FROM fills f WHERE f.environment = 'production' ORDER BY f.ts_ms, f.trade_id`,
      )
      .all() as Row[];
    const fills = fillRows.map((r) => {
      const fill: PrivateFill = { ...rowToFill(r), subaccount: Number(r['resolved']) };
      if (r['resolved_action'] !== null) fill.action = r['resolved_action'] as string;
      return fill;
    });
    const recordRows = this.db
      .prepare(
        `SELECT kind, record_key, record_time_ms, subaccount, raw FROM (
           SELECT kind, record_key, record_time_ms, subaccount, raw,
             ROW_NUMBER() OVER (PARTITION BY kind, record_key ORDER BY received_at_ms DESC, id DESC) AS rn
           FROM records WHERE environment = 'production')
         WHERE rn = 1 ORDER BY kind, record_key`,
      )
      .all() as Row[];
    const records = recordRows.map((r) => ({
      kind: r['kind'] as string,
      key: r['record_key'] as string,
      tsMs: r['record_time_ms'] === null ? null : Number(r['record_time_ms']),
      subaccount: r['subaccount'] === null ? null : Number(r['subaccount']),
      json: r['raw'] as string,
    }));
    return { fills, records };
  }

  /**
   * The markets the ledger's fills name (every subaccount, production rows only), and those with a `settlement` record (the `ticker` in its JSON;
   * a record whose JSON has none is passed over) or a `market-result` record (the `ticker` in its JSON too): both ascending, no repeats. A read only.
   */
  backfillTickers(): { held: string[]; settled: string[] } {
    const held = (
      this.db.prepare("SELECT DISTINCT ticker FROM fills WHERE environment = 'production' ORDER BY ticker").all() as Row[]
    ).map((r) => r['ticker'] as string);
    const settled = new Set<string>();
    const rows = this.db
      .prepare("SELECT kind, record_key, raw FROM records WHERE environment = 'production' AND kind IN ('settlement', 'market-result')")
      .all() as Row[];
    for (const r of rows) {
      try {
        const parsed: unknown = JSON.parse(r['raw'] as string);
        const ticker = isObject(parsed) ? parsed['ticker'] : undefined;
        if (typeof ticker === 'string' && ticker !== '') settled.add(ticker);
      } catch {
        // a record that can't be read names no market
      }
    }
    return { held, settled: [...settled].sort() };
  }

  /**
   * The earliest time the ledger holds anything of the owner's trading, Unix milliseconds: the least of the kept fills' `ts_ms` (Kalshi's
   * time of the fill) and the order events' `at_ms` (the time of the row's own step, by the core's clock; the commit is an order's earliest
   * row), or undefined when it holds neither. Kept copies in `fill_conflicts` and the audit log don't count. Reads only.
   */
  earliestHeldMs(): number | undefined {
    const row = this.db
      .prepare('SELECT MIN(m) AS m FROM (SELECT MIN(ts_ms) AS m FROM fills UNION ALL SELECT MIN(at_ms) AS m FROM order_events)')
      .get() as { m: number | bigint | null };
    return row.m === null ? undefined : Number(row.m);
  }

  /**
   * The fill catch-up's mark (step 10a): Kalshi's time up to which its fills have been read and handed to the ledger, Unix milliseconds,
   * kept in `meta` under {@link FILL_MARK_KEY}. Undefined when there is none, or when the stored text isn't a whole number above 0 in
   * plain digits (the catch-up then starts from the ledger's first day). Reads only.
   */
  fillMarkMs(): number | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(FILL_MARK_KEY) as { value: unknown } | undefined;
    const text = row?.value;
    if (typeof text !== 'string' || !/^[1-9][0-9]*$/.test(text)) return undefined;
    const ms = Number(text);
    return Number.isSafeInteger(ms) ? ms : undefined;
  }

  /**
   * Keeps the catch-up's mark (see {@link fillMarkMs}): inserts the `meta` key, or replaces that key's value. No other key, table or row is
   * touched. Throws `a request could not be read`, writing nothing, for anything but a safe whole number above 0.
   */
  setFillMarkMs(ms: number): void {
    if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 1) throw new Error('a request could not be read');
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(FILL_MARK_KEY, String(ms));
  }

  addRecord(input: LedgerRecordInput): AddRecordResult {
    const c = checkRecord(input);
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      // EXISTS queries: the stored versions' raw text isn't loaded.
      const exists = (sql: string, ...params: string[]): boolean =>
        Number((db.prepare(`SELECT EXISTS (${sql}) AS e`).get(...params) as { e: number | bigint }).e) === 1;
      let result: AddRecordResult;
      if (exists('SELECT 1 FROM records WHERE kind = ? AND record_key = ? AND raw = ?', c.kind, c.key, c.raw)) {
        result = 'repeat';
      } else {
        const earlier = exists('SELECT 1 FROM records WHERE kind = ? AND record_key = ?', c.kind, c.key);
        db.prepare(
          'INSERT INTO records (kind, record_key, environment, subaccount, record_time_ms, received_at_ms, raw) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(c.kind, c.key, this.environment, c.subaccount, c.recordTimeMs, c.receivedAtMs, c.raw);
        result = earlier ? 'changed' : 'added';
      }
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // SQLite already rolled the transaction back
      }
      throw err;
    }
  }

  /** Versions kept (every version counted) of one kind, or of every kind. */
  recordCount(kind?: RecordKind): number {
    const row =
      kind === undefined
        ? (this.db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number })
        : (this.db.prepare('SELECT COUNT(*) AS n FROM records WHERE kind = ?').get(String(kind)) as { n: number });
    return Number(row.n);
  }

  /** Every kept version of one record, oldest first (an optional field that is NULL is left out). */
  getRecordVersions(kind: RecordKind, key: string): StoredRecord[] {
    if (typeof kind !== 'string' || typeof key !== 'string') return [];
    const rows = this.db
      .prepare('SELECT kind, record_key, environment, subaccount, record_time_ms, received_at_ms, raw FROM records WHERE kind = ? AND record_key = ? ORDER BY id')
      .all(kind, key) as Row[];
    return rows.map((r) => {
      const out: StoredRecord = {
        kind: r['kind'] as RecordKind,
        key: r['record_key'] as string,
        environment: r['environment'] as LedgerEnvironment,
        receivedAtMs: r['received_at_ms'] as number,
        raw: r['raw'] as string,
      };
      if (r['subaccount'] !== null) out.subaccount = r['subaccount'] as number;
      if (r['record_time_ms'] !== null) out.recordTimeMs = r['record_time_ms'] as number;
      return out;
    });
  }

  /** The latest `record_time_ms` kept for a kind (and a subaccount, when given), or undefined when none has one. */
  latestRecordTimeMs(kind: RecordKind, subaccount?: number): number | undefined {
    if (typeof kind !== 'string') return undefined;
    let row: { m: number | null };
    if (subaccount === undefined) {
      row = this.db.prepare('SELECT MAX(record_time_ms) AS m FROM records WHERE kind = ?').get(kind) as { m: number | null };
    } else {
      if (typeof subaccount !== 'number' || !Number.isSafeInteger(subaccount)) return undefined;
      row = this.db.prepare('SELECT MAX(record_time_ms) AS m FROM records WHERE kind = ? AND subaccount = ?').get(kind, subaccount) as {
        m: number | null;
      };
    }
    return row.m === null ? undefined : Number(row.m);
  }

  fillCount(): number {
    return this.count('fills');
  }

  /** The copies kept for a differing fact (the extras, which only add a fact, are not counted). */
  conflictCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM fill_conflicts WHERE substr(differs, 1, 5) <> 'adds:'").get() as { n: number };
    return Number(row.n);
  }

  private count(table: 'fills' | 'fill_conflicts'): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    return Number(row.n);
  }

  getFill(tradeId: string): StoredFill | undefined {
    if (typeof tradeId !== 'string') return undefined;
    const r = this.db.prepare(`SELECT ${COLUMN_LIST} FROM fills WHERE trade_id = ?`).get(tradeId) as Row | undefined;
    if (r === undefined) return undefined;
    return {
      environment: r['environment'] as LedgerEnvironment,
      source: r['source'] as FillSource,
      receivedAtMs: r['received_at_ms'] as number,
      fill: rowToFill(r),
      raw: r['raw'] as string,
    };
  }

  schemaVersion(): number {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string };
    return Number(row.value);
  }

  quickCheck(): boolean {
    const rows = this.db.prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
    return rows.length === 1 && rows[0]?.quick_check === 'ok';
  }

  /** The daily backup, when one is due (see {@link backUpDailyCopy}). */
  backUpDaily(nowMs: number): DailyBackupResult {
    return backUpDailyCopy(this.db, this.file, nowMs);
  }

  // The committed orders (step 7a): see order-events.ts.
  commitOrder(input: OrderCommitInput): OrderCommitResult {
    return commitOrder(this.db, this.environment, input);
  }

  addOrderStep(input: OrderStepInput): OrderStepResult {
    return addOrderStep(this.db, this.environment, input);
  }

  dayCost(localDate: string, subaccount: number): number {
    return dayCost(this.db, localDate, subaccount);
  }

  latestLocalDate(): string | undefined {
    return latestLocalDate(this.db);
  }

  openOrders(): CommittedOrder[] {
    return openOrders(this.db);
  }

  endedOrdersSince(sinceMs: number, limit: number): EndedOrder[] {
    return endedOrdersSince(this.db, sinceMs, limit);
  }

  getOrder(orderKey: string): CommittedOrder | undefined {
    return getOrder(this.db, orderKey);
  }

  orderSteps(orderKey: string): OrderEvent[] {
    return orderSteps(this.db, orderKey);
  }

  orderKeyFor(orderId: string): string | undefined {
    return orderKeyFor(this.db, orderId);
  }

  /** Adds one audit row (version 5), stamped with this store's clock. Throws `an audit row could not be read`, writing nothing, for any malformed input. */
  addAudit(input: AuditInput): AuditAddResult {
    const c = checkAudit(input);
    const received = Date.now();
    // A clock fault is a failed write, not a bad row: another phrase, so a caller that treats BAD_AUDIT as a refusal for good doesn't drop the row.
    if (!Number.isSafeInteger(received) || received < 0) throw new Error('the ledger clock could not be read');
    // One INSERT is one statement, atomic by itself: a throw writes nothing.
    this.db
      .prepare('INSERT INTO audit_log (at_ms, source, kind, order_key, ticker, outcome, code, received_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.atMs, c.source, c.kind, c.orderKey, c.ticker, c.outcome, c.code, received);
    return 'added';
  }

  /** The audit rows with an id above `afterId`, oldest first, at most `limit` (1 to 10,000). */
  auditRows(afterId = 0, limit = 1000): AuditRow[] {
    if (typeof afterId !== 'number' || !Number.isSafeInteger(afterId) || afterId < 0) throw new Error('a request could not be read');
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new Error('a request could not be read');
    const rows = this.db
      .prepare('SELECT id, at_ms, source, kind, order_key, ticker, outcome, code, received_at_ms FROM audit_log WHERE id > ? ORDER BY id LIMIT ?')
      .all(afterId, limit) as Row[];
    return rows.map((r) => {
      const out: AuditRow = {
        id: Number(r['id']),
        atMs: Number(r['at_ms']),
        source: r['source'] as AuditSource,
        kind: r['kind'] as AuditKind,
        outcome: r['outcome'] as string,
        receivedAtMs: Number(r['received_at_ms']),
      };
      if (r['order_key'] !== null) out.orderKey = r['order_key'] as string;
      if (r['ticker'] !== null) out.ticker = r['ticker'] as string;
      if (r['code'] !== null) out.code = r['code'] as string;
      return out;
    });
  }

  /** The audit rows kept. */
  auditCount(): number {
    return countRows(this.db, 'audit_log');
  }
}
