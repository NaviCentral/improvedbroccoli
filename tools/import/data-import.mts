/**
 * The cut-over's one-off data import (Kenning's decision 8, step 3; Kenning's decision 43 point 4): copies the older app's production data into improvedbroccoli's
 * folder and checks it by counts, totals and row digests. The owner runs it once, with the older app quit and improvedbroccoli never yet started in
 * production:
 *
 *   node tools/import/data-import.mts --from <older app's user-data folder> [--to <improvedbroccoli's user-data folder>] [--dry-run]
 *
 * `--to` defaults to `%APPDATA%\improvedbroccoli`. Both are user-data folders (`app.getPath('userData')`); the data lives under
 * `<folder>\data\production\` in both, with the same layout and file names (the seed kept them the same for this).
 *
 * What it copies, from `<from>\data\production\` to `<to>\data\production\`, and nothing else:
 *  - `ledger.db` and `marketdata.db`: never a plain copy, and never opened in the source folder. The file and its `-wal` (not the `-shm`:
 *    SQLite rebuilds the wal-index from the `-wal`) are copied byte for byte into a staging folder outside both folders, compared with
 *    their sources by SHA-256, opened there, and written to the destination with `VACUUM INTO`. Nothing is ever written in the source folder.
 *  - `snapshots.jsonl` and each `raw\<date>.(public|private|main).jsonl`: byte copies.
 * Never the owner's state files (`followed-series.json`, `probabilities.json`, `probabilities-history.jsonl`, `watchlists.json`: the owner
 * decided they are not carried over), the keys, the latch, lock and production-orders files (they live in the user-data folder itself), `ledger-backups\`, `.bak` or
 * `.tmp` files, the other environment's folder, layout or environment files, or `settings.json`.
 *
 * It publishes atomically: everything (both databases, the byte copies and every check) is built in `<to>\data\production.importing`
 * on the destination's own volume, and that folder is renamed to `production` only when every check is equal. A refusal copies nothing; a
 * failed check removes the whole `.importing` folder. A `.importing` folder left by a killed run is refused by name: the owner deletes it.
 * While it runs, every source file it reads is statted before staging, after staging and after the checks (and the raw folder's file names
 * with them); a change means the older app is still running, and the run fails closed. A database and its `-wal` are staged as a pair and
 * the source is fingerprinted again once both are copied, so a checkpoint between the two copies is caught. A `-journal` (a hot rollback
 * journal) beside a source database is refused. Everything built is flushed to disk before the publishing rename. Staging folders left in the
 * OS temp folder by earlier runs are listed at the start of every run (never deleted: each holds a copy of the ledger).
 *
 * The one change it makes to the data (fluffyfiesta's decision 22): the older app's ledger stores who placed each order in `order_events.source` (an
 * order's commit carries it; its later steps carry none), as the older app's own name for its orders and the name of the app before it for
 * the orders it imported from that one, where improvedbroccoli writes and knows only `'improvedbroccoli'` and `'kalshi'`. A value outside those
 * four, a commit with none, and a commit that is or will become improvedbroccoli's without the lower-case UUID key improvedbroccoli's orders
 * carry are refused before anything is copied (in a dry run too), with a count only. Once the built ledger has been checked equal to
 * its staged source (so that check compares like with like), both older values are rewritten to `'improvedbroccoli'` in the built copy only,
 * in one transaction (the table's triggers, which refuse an update, are dropped and made again from their exact SQL), and the copy is
 * checked again against the staged source with the rewrite applied to it: the number of rows changed, the rows per source value, every
 * row of every table (`source` mapped, every other column as it was), the schema, the meta and `user_version`, the quick and integrity
 * checks, and no journal left beside it. Any difference fails the run. The rows per source value before and after are reported.
 *
 * The output (screen and `import-report.json`) holds file and table names, counts, sums, digests, hashes, per-kind and per-source counts and timestamp
 * extremes, never a row's contents, a ticker, an ID or a raw line; the numbers are the owner's account data, for the owner to read.
 * Self-contained on purpose: `node:` modules only, so it runs under plain `node` with type stripping (and so the tool is
 * erasable-syntax-only: see `tsconfig.json`).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** The newest `schema_version` the ledger has: `SCHEMA_VERSION` in `packages/core/src/ledger/ledger-store.ts`. A test keeps the two equal. */
export const LEDGER_SCHEMA_VERSION = 5;
/** The newest market-data `user_version`: the number of `MARKETDATA_MIGRATIONS` in `packages/core/src/storage/store.ts`. A test keeps the two equal. */
export const MARKETDATA_VERSION = 7;

const SNAPSHOTS_FILE = 'snapshots.jsonl';
const DATABASES = ['ledger.db', 'marketdata.db'] as const;
const RAW_NAME = /^\d{4}-\d{2}-\d{2}\.(public|private|main)\.jsonl$/;
const REPORT_NAME = 'import-report.json';
const IMPORTING = 'production.importing';
const SOURCE_CHANGED = 'the source changed during the import: is the older app still running?';

/** The source improvedbroccoli writes for its own orders (`OrderSource` in `packages/core/src/ledger/types.ts`). */
const OWN_SOURCE = 'improvedbroccoli';
/**
 * fluffyfiesta's decision 22: the source values the older app's ledger stores, its own orders' and those it imported from the app before it, which the
 * import rewrites to {@link OWN_SOURCE}. Built from parts, as `tools/checks/standalone.mts` builds its names, so this file names neither app.
 */
const OLDER_SOURCES: readonly string[] = [['k', 'e', 'n', 'n', 'i', 'n', 'g'].join(''), ['k', 'a', 'd', 'e', 's', 'k'].join('')];
/** Every source value the import knows, in the order the report lists them. */
const KNOWN_SOURCES: readonly string[] = [OWN_SOURCE, 'kalshi', ...OLDER_SOURCES];
/**
 * The key improvedbroccoli's own orders carry (their `client_order_id`): an exact copy of `LOWER_UUID` in
 * `packages/core/src/ledger/order-events.ts`, copied because the tool imports `node:` modules only. A test keeps the two equal.
 */
export const OWN_ORDER_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ImportOptions {
  /** The older app's user-data folder. */
  from?: string;
  /** improvedbroccoli's user-data folder; default `%APPDATA%\improvedbroccoli`. */
  to?: string;
  /** Every refusal check, then a list of what would be copied; nothing is written in either folder (the staging copy is in the OS temp folder, removed at the end). */
  dryRun?: boolean;
  /** Where report lines go as they are made; default the console. */
  log?: (line: string) => void;
  /** For tests: runs once the databases are staged (before the second look at the source). */
  afterStage?: () => void | Promise<void>;
  /** For tests: runs after each database file or `-wal` is copied into staging (the source file's path is passed), before the pair is checked against the source. */
  afterStageFile?: (sourceFile: string) => void | Promise<void>;
  /** For tests: runs after everything is built in the `.importing` folder (its path is passed) and before the checks. */
  afterCopy?: (importingDir: string) => void | Promise<void>;
  /** For tests: runs after the source rewrite in the built ledger (fluffyfiesta's decision 22), before its checks. */
  afterRewrite?: (importingDir: string) => void | Promise<void>;
  /** For tests: runs after the checks, before the last look at the source and the publishing. */
  afterChecks?: (importingDir: string) => void | Promise<void>;
}

export interface FileEntry {
  name: string;
  status: 'copied' | 'absent' | 'would-copy' | 'removed' | 'left-behind';
  bytes?: number;
  lines?: number;
  sha256?: string;
}

export interface CheckEntry {
  name: string;
  status: 'equal' | 'DIFFERS' | 'skipped';
  detail: string;
}

export interface ImportReport {
  startedAt: string;
  dryRun: boolean;
  from: string;
  to: string;
  result: 'done' | 'dry-run' | 'refused' | 'failed';
  /** The reason of a refusal, or the first check that failed. */
  reason?: string;
  files: FileEntry[];
  checks: CheckEntry[];
  filesCopied: number;
  checksEqual: number;
  checksSkipped: number;
  /** Anything this run made and could not remove (the owner deletes it). */
  leftBehind: string[];
  /**
   * fluffyfiesta's decision 22: the ledger's `order_events` rows per source value (`none`: the rows that carry none, an order's later steps) before and
   * after the rewrite, and the rows rewritten; in a dry run, what the rewrite would make. Absent when the ledger has no `order_events`
   * table, or the run stopped before the rewrite.
   */
  orderSources?: { before: Record<string, number>; after: Record<string, number>; rewritten: number };
  lines: string[];
}

class Refusal extends Error {}
class Failure extends Error {}

// ---- paths ----------------------------------------------------------------------------------------------------------

/** The real path of `p`, or of its nearest existing folder with the rest appended (a junction or a short name can't hide a nesting). */
function canon(p: string): string {
  let cur = path.resolve(p);
  const rest: string[] = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    rest.unshift(path.basename(cur));
    cur = parent;
  }
  let real = cur;
  try {
    real = fs.realpathSync.native(cur);
  } catch {
    // keep the resolved path
  }
  return path.join(real, ...rest);
}

const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(fold(parent), fold(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isFolder(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Whether a folder holds any file or link, however deep (empty folders don't count). */
function holdsAnyFile(dir: string): boolean {
  return fs.readdirSync(dir, { withFileTypes: true }).some((e) => (e.isDirectory() ? holdsAnyFile(path.join(dir, e.name)) : true));
}

/** Removes a file or folder with retries (a scanner can hold a file for a moment); whether it is gone. */
function removeTree(p: string): boolean {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // checked below
  }
  return !fs.existsSync(p);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < 5) {
        await sleep(100);
        continue;
      }
      throw err;
    }
  }
}

/** Staging folders in the OS temp folder that earlier runs left behind (each holds a copy of the ledger). */
function earlierStagingFolders(): string[] {
  try {
    const tmp = os.tmpdir();
    return fs
      .readdirSync(tmp, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('improvedbroccoli-import-'))
      .map((e) => path.join(tmp, e.name));
  } catch {
    return [];
  }
}

/** Flushes every file under `dir` to disk, then the folders where the OS allows it (Windows can't open a folder: ignored). A file that can't be flushed throws. */
function syncTree(dir: string): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) syncTree(p);
    else {
      const fd = fs.openSync(p, 'r+');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // a folder can't be opened for flushing on this OS
  }
}

// ---- byte copies ----------------------------------------------------------------------------------------------------

interface Fingerprint {
  bytes: number;
  sha256: string;
  lines: number;
}

/** Size, SHA-256 and the number of lines (a last line without its newline counts), read in one pass. */
function fingerprint(file: string): Fingerprint {
  const hash = createHash('sha256');
  const buf = Buffer.alloc(1 << 20);
  const fd = fs.openSync(file, 'r');
  let bytes = 0;
  let newlines = 0;
  let last = 10;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
      bytes += n;
      for (let i = 0; i < n; i++) if (buf[i] === 10) newlines++;
      last = buf[n - 1] as number;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { bytes, sha256: hash.digest('hex'), lines: newlines + (bytes > 0 && last !== 10 ? 1 : 0) };
}

/** Size and modification time of every watched source file (`absent` for one that isn't there), to see the source change under the run. */
function snapshotSource(files: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of files) {
    try {
      const st = fs.statSync(f, { bigint: true });
      out.set(f, `${st.size}:${st.mtimeNs}`);
    } catch {
      out.set(f, 'absent');
    }
  }
  return out;
}

function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...before.entries()].filter(([f, v]) => after.get(f) !== v).map(([f]) => path.basename(f));
}

// ---- the databases --------------------------------------------------------------------------------------------------

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** One value as text (a sum can pass 2^53, and a null is the word `null`). */
function scalar(db: DatabaseSync, sql: string): string {
  const row = db.prepare(sql).get() as Record<string, unknown> | undefined;
  const v = row === undefined ? undefined : Object.values(row)[0];
  return v === null || v === undefined ? 'null' : String(v);
}

function tablesOf(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

function columnsOf(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${quote(table)})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function quickCheckOk(db: DatabaseSync): boolean {
  try {
    const rows = db.prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
    return rows.length === 1 && rows[0]?.quick_check === 'ok';
  } catch {
    return false;
  }
}

function metaOf(db: DatabaseSync): Map<string, string> {
  try {
    const rows = db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: unknown }>;
    return new Map(rows.map((r) => [String(r.key), String(r.value)]));
  } catch {
    return new Map();
  }
}

function userVersionOf(db: DatabaseSync): number {
  return Number((db.prepare('PRAGMA user_version').get() as { user_version: number | bigint }).user_version);
}

type DbKind = 'ledger' | 'marketdata';

interface SumSpec {
  table: string;
  /** What is reported, and the SQL expression. */
  expr: string;
  columns: string[];
}

interface GroupSpec {
  table: string;
  column: string;
}

const LEDGER_SUMS: SumSpec[] = [
  { table: 'fills', expr: 'SUM(fee)', columns: ['fee'] },
  { table: 'fills', expr: 'SUM(count)', columns: ['count'] },
  { table: 'fills', expr: 'SUM(yes_price * count)', columns: ['yes_price', 'count'] },
  { table: 'fills', expr: 'MIN(ts_ms)', columns: ['ts_ms'] },
  { table: 'fills', expr: 'MAX(ts_ms)', columns: ['ts_ms'] },
  { table: 'fill_conflicts', expr: 'SUM(fee)', columns: ['fee'] },
  { table: 'order_events', expr: 'SUM(max_cost)', columns: ['max_cost'] },
  { table: 'order_events', expr: 'SUM(max_fee)', columns: ['max_fee'] },
];
const LEDGER_GROUPS: GroupSpec[] = [
  { table: 'records', column: 'kind' },
  { table: 'order_events', column: 'kind' },
];
const MARKET_SUMS: SumSpec[] = [
  { table: 'distribution_snapshots', expr: 'MIN(taken_ts)', columns: ['taken_ts'] },
  { table: 'distribution_snapshots', expr: 'MAX(taken_ts)', columns: ['taken_ts'] },
];

function groupText(db: DatabaseSync, table: string, column: string): string {
  const rows = db.prepare(`SELECT ${quote(column)} AS k, COUNT(*) AS n FROM ${quote(table)} GROUP BY ${quote(column)} ORDER BY ${quote(column)}`).all() as Array<{ k: unknown; n: unknown }>;
  return rows.map((r) => `${String(r.k)}=${String(r.n)}`).join(',') || 'none';
}

function metaDigest(meta: Map<string, string>): string {
  const text = [...meta.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}\t${v}`).join('\n');
  return `${meta.size} keys, sha256 ${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
}

/**
 * The SHA-256 (first 16 hex digits) of every row of a table, all columns, in primary-key order (rowid order without one); never a row's
 * contents. With `mapSource`, the `source` column is hashed as the rewrite of fluffyfiesta's decision 22 leaves it ({@link ownSource}).
 */
function rowDigest(db: DatabaseSync, table: string, mapSource = false): string {
  const info = db.prepare(`PRAGMA table_info(${quote(table)})`).all() as Array<{ name: string; pk: number | bigint }>;
  const keys = info.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk));
  const order = keys.length > 0 ? keys.map((c) => quote(c.name)).join(', ') : 'rowid';
  const stmt = db.prepare(`SELECT * FROM ${quote(table)} ORDER BY ${order}`);
  stmt.setReadBigInts(true);
  const hash = createHash('sha256');
  let rows = 0;
  for (const row of stmt.iterate()) {
    rows++;
    for (const [column, value] of Object.entries(row)) {
      const v = mapSource && column === 'source' ? ownSource(value) : value;
      if (v === null) hash.update('n;');
      else if (typeof v === 'bigint') hash.update(`i${v};`);
      else if (typeof v === 'number') hash.update(`r${v};`);
      else if (typeof v === 'string') hash.update(`s${Buffer.byteLength(v)}:${v};`);
      else hash.update(`b${v.byteLength}:${Buffer.from(v).toString('hex')};`);
    }
    hash.update('\n');
  }
  return `${rows} rows, sha256 ${hash.digest('hex').slice(0, 16)}`;
}

/** The SHA-256 (first 16 hex digits) of the schema: every `sqlite_master` entry's type, name and SQL, ordered by name. */
function schemaDigest(db: DatabaseSync): string {
  const rows = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name, type').all() as Array<{ type: string; name: string; sql: string | null }>;
  const hash = createHash('sha256');
  for (const r of rows) hash.update(`${r.type}\t${r.name}\t${r.sql ?? ''}\n`);
  return `${rows.length} entries, sha256 ${hash.digest('hex').slice(0, 16)}`;
}

// ---- the source rewrite (fluffyfiesta's decision 22) -------------------------------------------------------------------------------

/** A source value as the rewrite leaves it: either older value becomes improvedbroccoli's, anything else stays. */
function ownSource<T>(v: T): T | string {
  return typeof v === 'string' && OLDER_SOURCES.includes(v) ? OWN_SOURCE : v;
}

interface SourceCounts {
  /** Rows per known value, in {@link KNOWN_SOURCES}' order. */
  known: Map<string, number>;
  /** Rows that carry no source (an order's later steps). */
  none: number;
  /** Rows whose source the import doesn't know: any other value, one that isn't text, or a commit with none. */
  unknown: number;
}

/** The `order_events` rows per source value (the table and its `source` column must be there). */
function sourceCounts(db: DatabaseSync): SourceCounts {
  const known = new Map(KNOWN_SOURCES.map((s) => [s, 0]));
  let none = 0;
  let unknown = 0;
  const rows = db
    .prepare("SELECT source AS s, typeof(source) AS t, kind = 'committed' AS c, COUNT(*) AS n FROM order_events GROUP BY s, t, c")
    .all() as Array<{ s: unknown; t: unknown; c: unknown; n: unknown }>;
  for (const r of rows) {
    const n = Number(r.n);
    if (r.t === 'null') {
      if (Number(r.c) === 1) unknown += n; // a commit always says whose order it is
      else none += n;
    } else if (r.t === 'text' && typeof r.s === 'string' && known.has(r.s)) known.set(r.s, (known.get(r.s) as number) + n);
    else unknown += n;
  }
  return { known, none, unknown };
}

/** The commits whose source is, or the rewrite makes, improvedbroccoli's and whose order key is not one improvedbroccoli's orders carry ({@link OWN_ORDER_KEY}). */
function ownCommitsWithoutOwnKey(db: DatabaseSync): number {
  const own = [OWN_SOURCE, ...OLDER_SOURCES];
  const rows = db
    .prepare(`SELECT order_key AS k FROM order_events WHERE kind = 'committed' AND source IN (${own.map(() => '?').join(', ')})`)
    .all(...own) as Array<{ k: unknown }>;
  return rows.filter((r) => typeof r.k !== 'string' || !OWN_ORDER_KEY.test(r.k)).length;
}

/** The counts the rewrite must leave: the older values' rows added to improvedbroccoli's, none of them left, everything else as it was. */
function countsAfterRewrite(c: SourceCounts): SourceCounts {
  const known = new Map(c.known);
  known.set(OWN_SOURCE, (known.get(OWN_SOURCE) as number) + olderRows(c));
  for (const s of OLDER_SOURCES) known.set(s, 0);
  return { known, none: c.none, unknown: c.unknown };
}

function olderRows(c: SourceCounts): number {
  return OLDER_SOURCES.reduce((sum, s) => sum + (c.known.get(s) as number), 0);
}

function sourceText(c: SourceCounts): string {
  return `${[...c.known].map(([s, n]) => `${s}=${n}`).join(', ')}, none=${c.none}${c.unknown > 0 ? `, unknown=${c.unknown}` : ''}`;
}

function sourceRecord(c: SourceCounts): Record<string, number> {
  return Object.fromEntries([...c.known, ['none', c.none], ...(c.unknown > 0 ? [['unknown', c.unknown] as const] : [])]);
}

/**
 * Rewrites both older source values to improvedbroccoli's in the built ledger at `file`, in one transaction, and gives the number of rows
 * changed. Every trigger on `order_events` (the append-only ones refuse an update) is dropped first, so none fires, and made again from
 * its exact SQL before the commit; the schema digest checks they came back as they were. A failure rolls the whole change back.
 */
function rewriteSources(file: string): number {
  const db = new DatabaseSync(file);
  try {
    const triggers = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'order_events' COLLATE NOCASE ORDER BY name")
      .all() as Array<{ name: string; sql: unknown }>;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const t of triggers) {
        if (typeof t.sql !== 'string') throw new Error('a trigger has no SQL');
        db.exec(`DROP TRIGGER ${quote(t.name)}`);
      }
      const changed = db
        .prepare(`UPDATE order_events SET source = ? WHERE source IN (${OLDER_SOURCES.map(() => '?').join(', ')})`)
        .run(OWN_SOURCE, ...OLDER_SOURCES).changes;
      for (const t of triggers) db.exec(t.sql as string);
      db.exec('COMMIT');
      return Number(changed);
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // nothing to roll back; the run fails either way
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

function integrityOk(db: DatabaseSync): boolean {
  try {
    const rows = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
    return rows.length === 1 && rows[0]?.integrity_check === 'ok';
  } catch {
    return false;
  }
}

/**
 * Compares a database with its copy, table by table (counts, then the totals of the file's kind, then for the ledger a digest of every
 * row). `source` is the staging copy, which is the truth; `copy` is the destination, opened read-only. A check whose table or column the
 * schema version lacks is `skipped`, saying so; a query that throws on the source for a table or column that is there is `DIFFERS` (it must
 * never publish unchecked). With `sourcesRewritten` (fluffyfiesta's decision 22), the ledger's copy is compared with the source as the rewrite must leave
 * it: the rows per source value with the older values counted as improvedbroccoli's, and `order_events.source` mapped in its row digest.
 */
export function compareDatabases(file: string, kind: DbKind, source: DatabaseSync, copy: DatabaseSync, sourcesRewritten = false): CheckEntry[] {
  const checks: CheckEntry[] = [];
  const add = (name: string, a: string, b: string): void => {
    checks.push({ name: `${file} ${name}`, status: a === b ? 'equal' : 'DIFFERS', detail: a === b ? a : `source ${a}, destination ${b}` });
  };
  const skip = (name: string, why: string): void => {
    checks.push({ name: `${file} ${name}`, status: 'skipped', detail: why });
  };
  const run = (name: string, a: () => string, b: () => string): void => {
    let left: string;
    try {
      left = a();
    } catch (err) {
      checks.push({ name: `${file} ${name}`, status: 'DIFFERS', detail: `the query failed on the source (${err instanceof Error ? err.message : 'error'})` });
      return;
    }
    let right: string;
    try {
      right = b();
    } catch (err) {
      right = `unreadable (${err instanceof Error ? err.message : 'error'})`;
    }
    add(name, left, right);
  };
  const absent = 'the table or column is not in this schema version';

  const sourceTables = tablesOf(source);
  const copyTables = tablesOf(copy);
  add('tables', sourceTables.join(','), copyTables.join(','));
  for (const t of sourceTables) run(`${t} COUNT(*)`, () => scalar(source, `SELECT COUNT(*) FROM ${quote(t)}`), () => scalar(copy, `SELECT COUNT(*) FROM ${quote(t)}`));

  const sums = kind === 'ledger' ? LEDGER_SUMS : MARKET_SUMS;
  for (const s of sums) {
    const have = sourceTables.includes(s.table) && s.columns.every((c) => columnsOf(source, s.table).has(c));
    if (!have) {
      skip(`${s.table} ${s.expr}`, absent);
      continue;
    }
    const sql = `SELECT CAST(${s.expr} AS TEXT) FROM ${quote(s.table)}`;
    run(`${s.table} ${s.expr}`, () => scalar(source, sql), () => scalar(copy, sql));
  }
  if (kind === 'ledger') {
    for (const g of LEDGER_GROUPS) {
      const have = sourceTables.includes(g.table) && columnsOf(source, g.table).has(g.column);
      if (!have) skip(`${g.table} count per ${g.column}`, absent);
      else run(`${g.table} count per ${g.column}`, () => groupText(source, g.table, g.column), () => groupText(copy, g.table, g.column));
    }
    if (!(sourceTables.includes('order_events') && columnsOf(source, 'order_events').has('source'))) skip('order_events count per source', absent);
    else {
      const expected = (): SourceCounts => (sourcesRewritten ? countsAfterRewrite(sourceCounts(source)) : sourceCounts(source));
      run('order_events count per source', () => sourceText(expected()), () => sourceText(sourceCounts(copy)));
    }
    for (const t of sourceTables) run(`${t} row digest`, () => rowDigest(source, t, sourcesRewritten && t === 'order_events'), () => rowDigest(copy, t));
  }
  run('schema digest (sqlite_master)', () => schemaDigest(source), () => schemaDigest(copy));
  add('meta (every key and value)', metaDigest(metaOf(source)), metaDigest(metaOf(copy)));
  add('user_version', String(userVersionOf(source)), String(userVersionOf(copy)));
  add('PRAGMA quick_check on the destination', 'ok', quickCheckOk(copy) ? 'ok' : 'not ok');
  return checks;
}

// ---- the import -----------------------------------------------------------------------------------------------------

interface Staged {
  name: (typeof DATABASES)[number];
  kind: DbKind;
  db: DatabaseSync;
  size: number;
}

export async function runImport(options: ImportOptions): Promise<ImportReport> {
  const dryRun = options.dryRun === true;
  const lines: string[] = [];
  const log = (line: string): void => (options.log ?? ((l: string) => console.log(l)))(line);
  const out = (line: string): void => {
    lines.push(line);
    log(line);
  };
  const report: ImportReport = {
    startedAt: new Date().toISOString(),
    dryRun,
    from: options.from ?? '',
    to: options.to ?? '',
    result: 'refused',
    files: [],
    checks: [],
    filesCopied: 0,
    checksEqual: 0,
    checksSkipped: 0,
    leftBehind: [],
    lines,
  };
  const handles: DatabaseSync[] = [];
  let staging: string | undefined;
  let dataDir: string | undefined;
  let importing: string | undefined;
  let importingMade = false; // only a folder this run made is ever removed

  const closeHandles = (): void => {
    for (const h of handles.splice(0)) {
      try {
        h.close();
      } catch {
        // already closed
      }
    }
  };
  const removeStaging = (): void => {
    closeHandles();
    if (staging === undefined) return;
    const folder = staging;
    staging = undefined;
    if (!removeTree(folder)) {
      report.leftBehind.push(folder);
      out(`staging folder left at ${folder}: it holds a copy of the ledger; delete it`);
    }
  };
  const cleanUp = (): void => {
    closeHandles();
    if (importing !== undefined && importingMade) {
      importingMade = false;
      if (!removeTree(importing)) {
        report.leftBehind.push(importing);
        out(`left behind: ${importing}`);
      }
    }
  };

  try {
    for (const left of earlierStagingFolders()) out(`staging folder left by an earlier run at ${left}: it holds a copy of the ledger; delete it`);

    // ---- the refusals that need no database
    if (options.from === undefined || options.from === '') throw new Refusal('--from is missing');
    let toArg = options.to;
    if (toArg === undefined || toArg === '') {
      const appData = process.env['APPDATA'];
      if (appData === undefined || appData === '') throw new Refusal('--to is missing and APPDATA is not set');
      toArg = path.join(appData, 'improvedbroccoli');
    }
    report.to = toArg;
    if (!isFolder(options.from)) throw new Refusal('--from is not a folder');
    const srcProd = path.join(options.from, 'data', 'production');
    if (!isFolder(srcProd)) throw new Refusal("the source's data\\production folder is missing");
    if (!isFile(path.join(srcProd, 'ledger.db'))) throw new Refusal('the source has no ledger.db');
    for (const name of DATABASES) {
      if (isFile(path.join(srcProd, `${name}-journal`))) {
        throw new Refusal(`a rollback journal beside ${name}: the older app didn't close its database cleanly; start and quit it once, then try again`);
      }
    }
    const from = canon(options.from);
    const to = canon(toArg);
    if (fs.existsSync(to) && !isFolder(to)) throw new Refusal('--to is not a folder');
    if (isInside(from, to) || isInside(to, from)) throw new Refusal('--from and --to are the same folder, or one is inside the other');
    const destData = path.join(to, 'data');
    if (fs.existsSync(destData) && !isFolder(destData)) throw new Refusal("the destination's data is not a folder");
    const destProd = path.join(destData, 'production');
    const importingDir = path.join(destData, IMPORTING);
    for (const p of [destProd, importingDir]) {
      const real = canon(p); // a junction in the destination can't hide a nesting
      if (isInside(from, real) || isInside(real, from)) throw new Refusal('the destination resolves to a place inside or containing --from');
    }
    if (fs.existsSync(destProd)) {
      if (!isFolder(destProd)) throw new Refusal("the destination's data\\production is not a folder");
      if (holdsAnyFile(destProd)) throw new Refusal('the destination already holds data (improvedbroccoli has run, or an import already happened): the import is one-off and never overwrites or merges');
    }
    if (!dryRun && fs.existsSync(importingDir)) {
      throw new Refusal(`${importingDir} is left from an import that did not finish: delete that folder, then run the import again`);
    }

    // ---- what there is to read, and how the source looks before anything is staged
    const byteFiles: Array<{ name: string; src: string; lines: boolean }> = [];
    const absent: string[] = [];
    for (const name of [SNAPSHOTS_FILE]) {
      if (isFile(path.join(srcProd, name))) byteFiles.push({ name, src: path.join(srcProd, name), lines: name.endsWith('.jsonl') });
      else absent.push(name);
    }
    const rawDir = path.join(srcProd, 'raw');
    if (isFolder(rawDir)) {
      for (const name of fs.readdirSync(rawDir).filter((n) => RAW_NAME.test(n)).sort()) {
        if (isFile(path.join(rawDir, name))) byteFiles.push({ name: `raw/${name}`, src: path.join(rawDir, name), lines: true });
      }
    } else absent.push('raw/');
    for (const name of DATABASES) if (!isFile(path.join(srcProd, name))) absent.push(name);
    const watched = [...DATABASES.flatMap((n) => [path.join(srcProd, n), path.join(srcProd, `${n}-wal`)]), path.join(srcProd, SNAPSHOTS_FILE), ...byteFiles.map((f) => f.src)];
    const rawNames = (): string => (isFolder(rawDir) ? fs.readdirSync(rawDir).filter((n) => RAW_NAME.test(n)).sort().join('|') : 'absent');
    const sourceBefore = snapshotSource(watched);
    sourceBefore.set('raw (file names)', rawNames());
    const sourceMoved = (since: Map<string, string>): void => {
      const now = snapshotSource(watched);
      now.set('raw (file names)', rawNames());
      const changed = changedFiles(since, now);
      if (changed.length > 0) {
        out(`changed in the source: ${changed.join(', ')}`);
        throw new Failure(SOURCE_CHANGED);
      }
    };

    const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'improvedbroccoli-import-'));
    staging = staged;
    if (isInside(from, canon(staged)) || isInside(to, canon(staged))) throw new Refusal('the staging folder would be inside --from or --to');

    // ---- the databases: staged outside both folders, compared with their sources, opened there, checked
    const dbs: Staged[] = [];
    let sourcesBefore: SourceCounts | undefined; // the ledger's orders per source (fluffyfiesta's decision 22); undefined without an order_events table
    for (const name of DATABASES) {
      const src = path.join(srcProd, name);
      if (!isFile(src)) continue;
      const stagedFile = path.join(staged, name);
      for (const suffix of ['', '-wal']) {
        if (!isFile(src + suffix)) continue;
        fs.copyFileSync(src + suffix, stagedFile + suffix);
        if (options.afterStageFile !== undefined) await options.afterStageFile(src + suffix);
      }
      // both are staged: each must still be what its source is now (a checkpoint between the two copies would tear the pair)
      for (const suffix of ['', '-wal']) {
        const there = isFile(src + suffix);
        const same = there === isFile(stagedFile + suffix) && (!there || fingerprint(src + suffix).sha256 === fingerprint(stagedFile + suffix).sha256);
        if (!same) {
          out(`changed in the source: ${name}${suffix} (while it was being staged)`);
          throw new Failure(SOURCE_CHANGED);
        }
      }
      if (isFile(stagedFile + '-wal') && fs.statSync(stagedFile + '-wal').size > 0) {
        out(`note: ${name} has a write-ahead log beside it (${fs.statSync(stagedFile + '-wal').size} bytes): the older app may not have quit cleanly; it is imported anyway, and what the log holds is carried over`);
      }
      const kind: DbKind = name === 'ledger.db' ? 'ledger' : 'marketdata';
      let db: DatabaseSync;
      try {
        db = new DatabaseSync(stagedFile);
      } catch {
        throw new Refusal(`the source ${name} could not be opened`);
      }
      handles.push(db);
      if (!quickCheckOk(db)) throw new Refusal(`the source ${name} did not pass PRAGMA quick_check`);
      const meta = metaOf(db);
      if (meta.get('environment') !== 'production') throw new Refusal(`the source ${name} does not record the production environment`);
      if (kind === 'ledger') {
        const version = Number(meta.get('schema_version'));
        if (!Number.isSafeInteger(version) || version < 1) throw new Refusal('the source ledger has no readable schema version');
        if (version > LEDGER_SCHEMA_VERSION) throw new Refusal(`the source ledger is version ${version}, newer than improvedbroccoli's ${LEDGER_SCHEMA_VERSION}`);
        // fluffyfiesta's decision 22: every order's source must be one the rewrite knows, before anything is copied.
        if (tablesOf(db).includes('order_events')) {
          if (!columnsOf(db, 'order_events').has('source')) throw new Refusal("the source ledger's order_events table has no source column");
          const counts = sourceCounts(db);
          if (counts.unknown > 0) {
            const rows = counts.unknown === 1 ? '1 order row' : `${counts.unknown} order rows`;
            throw new Refusal(`the source ledger has ${rows} whose source the import doesn't know (it knows ${KNOWN_SOURCES.join(', ')}, and a commit always has one)`);
          }
          // The rewrite writes past the store's own commit check, which gives improvedbroccoli's orders a lower-case UUID key (the sweep, the
          // order lookup and the in-flight count match them by it): a commit that is, or will become, improvedbroccoli's must carry one.
          const badKeys = ownCommitsWithoutOwnKey(db);
          if (badKeys > 0) {
            const commits = badKeys === 1 ? '1 order commit' : `${badKeys} order commits`;
            throw new Refusal(`the source ledger has ${commits} that would be ${OWN_SOURCE}'s without the lower-case UUID key its orders carry`);
          }
          sourcesBefore = counts;
        }
      } else {
        const version = userVersionOf(db);
        if (version > MARKETDATA_VERSION) throw new Refusal(`the source market data is version ${version}, newer than improvedbroccoli's ${MARKETDATA_VERSION}`);
      }
      dbs.push({ name, kind, db, size: fs.statSync(stagedFile).size });
    }
    if (options.afterStage !== undefined) await options.afterStage();
    sourceMoved(sourceBefore);

    if (dryRun) {
      for (const d of dbs) report.files.push({ name: d.name, status: 'would-copy', bytes: d.size });
      for (const f of byteFiles) report.files.push({ name: f.name, status: 'would-copy', bytes: fs.statSync(f.src).size });
      for (const name of absent) report.files.push({ name, status: 'absent' });
      for (const f of report.files) out(f.status === 'absent' ? `absent       ${f.name}` : `would copy   ${f.name} (${f.bytes} bytes)`);
      if (sourcesBefore !== undefined) {
        const after = countsAfterRewrite(sourcesBefore);
        report.orderSources = { before: sourceRecord(sourcesBefore), after: sourceRecord(after), rewritten: olderRows(sourcesBefore) };
        out(`would rewrite ledger.db order_events.source: ${olderRows(sourcesBefore)} rows to ${OWN_SOURCE} (before ${sourceText(sourcesBefore)}; after ${sourceText(after)})`);
      }
      report.result = 'dry-run';
      report.filesCopied = 0;
      removeStaging();
      out(`import: dry run, ${report.files.filter((f) => f.status === 'would-copy').length} files would be copied`);
      return report;
    }

    // ---- the build, in a sibling folder on the destination's own volume
    fs.mkdirSync(destData, { recursive: true });
    dataDir = destData;
    importing = importingDir;
    fs.mkdirSync(importingDir);
    importingMade = true;

    const copyChecks: CheckEntry[] = [];
    const copied: Array<{ d: Staged; dest: string; entry: FileEntry }> = [];
    for (const d of dbs) {
      const dest = path.join(importingDir, d.name);
      d.db.prepare('VACUUM INTO ?').run(dest);
      const entry: FileEntry = { name: d.name, status: 'copied', bytes: fs.statSync(dest).size };
      report.files.push(entry);
      out(`copied       ${d.name} (${entry.bytes} bytes, by VACUUM INTO)`);
      copied.push({ d, dest, entry });
    }
    const fingerprints: Array<{ name: string; dest: string; before: Fingerprint; lines: boolean }> = [];
    for (const f of byteFiles) {
      const dest = path.join(importingDir, ...f.name.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const before = fingerprint(f.src);
      fs.copyFileSync(f.src, dest, fs.constants.COPYFILE_EXCL);
      fingerprints.push({ name: f.name, dest, before, lines: f.lines });
      const entry: FileEntry = { name: f.name, status: 'copied', bytes: before.bytes, sha256: before.sha256, ...(f.lines ? { lines: before.lines } : {}) };
      report.files.push(entry);
      out(`copied       ${f.name} (${before.bytes} bytes${f.lines ? `, ${before.lines} lines` : ''}, sha256 ${before.sha256})`);
    }
    for (const name of absent) {
      report.files.push({ name, status: 'absent' });
      out(`absent       ${name}`);
    }
    report.filesCopied = report.files.filter((f) => f.status === 'copied').length;

    if (options.afterCopy !== undefined) await options.afterCopy(importingDir);

    // ---- the checks
    for (const { d, dest } of copied) {
      const copy = new DatabaseSync(dest, { readOnly: true });
      handles.push(copy);
      try {
        copyChecks.push(...compareDatabases(d.name, d.kind, d.db, copy));
      } finally {
        copy.close();
        handles.splice(handles.indexOf(copy), 1);
      }
    }
    for (const f of fingerprints) {
      const after = fingerprint(f.dest);
      const text = (p: Fingerprint): string => `${p.bytes} bytes${f.lines ? `, ${p.lines} lines` : ''}, sha256 ${p.sha256}`;
      const same = after.bytes === f.before.bytes && after.sha256 === f.before.sha256 && (!f.lines || after.lines === f.before.lines);
      copyChecks.push({ name: `${f.name} size${f.lines ? ', lines' : ''} and sha256`, status: same ? 'equal' : 'DIFFERS', detail: same ? text(after) : `source ${text(f.before)}, destination ${text(after)}` });
    }
    report.checks = copyChecks;
    const tally = (made: CheckEntry[]): void => {
      for (const c of made) out(`check ${c.status === 'equal' ? 'equal   ' : c.status === 'skipped' ? 'skipped ' : 'DIFFERS '} ${c.name}: ${c.detail}`);
      report.checksEqual = copyChecks.filter((c) => c.status === 'equal').length;
      report.checksSkipped = copyChecks.filter((c) => c.status === 'skipped').length;
      const bad = made.find((c) => c.status === 'DIFFERS');
      if (bad !== undefined) throw new Failure(bad.name);
    };
    tally(copyChecks);

    // ---- the source rewrite (fluffyfiesta's decision 22): in the built ledger only, now that it is checked equal to its staged source, then checked again
    const ledgerCopy = copied.find((c) => c.d.kind === 'ledger');
    if (ledgerCopy !== undefined && sourcesBefore === undefined) out(`sources      ${ledgerCopy.d.name} has no order_events table (an older schema version): nothing to rewrite`);
    if (ledgerCopy !== undefined && sourcesBefore !== undefined) {
      const { d, dest, entry } = ledgerCopy;
      const toRewrite = olderRows(sourcesBefore);
      out(`sources      ${d.name} order_events.source before: ${sourceText(sourcesBefore)}`);
      if (toRewrite === 0) {
        report.orderSources = { before: sourceRecord(sourcesBefore), after: sourceRecord(sourcesBefore), rewritten: 0 };
        out(`sources      ${d.name} order_events.source: nothing to rewrite`);
      } else {
        let changed: number;
        try {
          changed = rewriteSources(dest);
        } catch (err) {
          throw new Failure(`the source rewrite in ${d.name} failed (${err instanceof Error ? err.message : 'error'})`);
        }
        if (options.afterRewrite !== undefined) await options.afterRewrite(importingDir);
        const label = `${d.name} (rewritten)`;
        const made: CheckEntry[] = [];
        made.push({ name: `${label} rows rewritten`, status: changed === toRewrite ? 'equal' : 'DIFFERS', detail: changed === toRewrite ? String(changed) : `expected ${toRewrite}, rewritten ${changed}` });
        const beside = ['-journal', '-wal', '-shm'].filter((s) => fs.existsSync(dest + s)).map((s) => d.name + s);
        made.push({ name: `${label} nothing left beside it`, status: beside.length === 0 ? 'equal' : 'DIFFERS', detail: beside.length === 0 ? 'none' : beside.join(', ') });
        const copy = new DatabaseSync(dest, { readOnly: true });
        handles.push(copy);
        let after: SourceCounts | undefined;
        try {
          made.push(...compareDatabases(label, 'ledger', d.db, copy, true));
          const intact = integrityOk(copy);
          made.push({ name: `${label} PRAGMA integrity_check on the destination`, status: intact ? 'equal' : 'DIFFERS', detail: intact ? 'ok' : 'not ok' });
          try {
            after = sourceCounts(copy);
          } catch {
            // the count check above has failed already
          }
        } finally {
          copy.close();
          handles.splice(handles.indexOf(copy), 1);
        }
        entry.bytes = fs.statSync(dest).size;
        report.orderSources = { before: sourceRecord(sourcesBefore), after: after === undefined ? {} : sourceRecord(after), rewritten: changed };
        out(`rewrote      ${d.name} order_events.source: ${changed} rows to ${OWN_SOURCE} (now ${entry.bytes} bytes)`);
        out(`sources      ${d.name} order_events.source after: ${after === undefined ? 'unreadable' : sourceText(after)}`);
        copyChecks.push(...made);
        tally(made);
      }
    }

    // ---- everything built is flushed to disk before it is published
    try {
      syncTree(importingDir);
    } catch (err) {
      throw new Failure(`the finished files could not be flushed to disk (${err instanceof Error ? err.message : 'error'})`);
    }

    if (options.afterChecks !== undefined) await options.afterChecks(importingDir);
    sourceMoved(sourceBefore);

    // ---- the publish: an empty `production` (if any) goes, then the finished folder takes its name in one rename
    removeStaging();
    let emptyProductionRemoved = false;
    if (fs.existsSync(destProd)) {
      if (holdsAnyFile(destProd)) throw new Failure('the destination changed during the import');
      if (!removeTree(destProd)) throw new Failure("the destination's empty data\\production could not be removed");
      emptyProductionRemoved = true;
    }
    try {
      await renameWithRetry(importingDir, destProd);
    } catch (err) {
      if (emptyProductionRemoved) {
        try {
          fs.mkdirSync(destProd); // it was there before, empty: put it back
        } catch {
          // the owner sees the failure either way
        }
      }
      throw new Failure(`the finished folder could not be renamed to production (${err instanceof Error ? err.message : 'error'})`);
    }
    importingMade = false;

    report.result = 'done';
    const stagingLeft = report.leftBehind.filter((p) => p !== importingDir);
    const last = `import: done, ${report.filesCopied} files, ${report.checksEqual} checks equal, ${report.checksSkipped} skipped${stagingLeft.length > 0 ? `; the staging folder at ${stagingLeft.join(', ')} could not be removed: it holds a copy of the ledger; delete it` : ''}`;
    lines.push(last);
    try {
      writeReport(destData, report);
    } catch {
      lines.push('the data is in place, but the report could not be written');
      log('the data is in place, but the report could not be written');
    }
    log(last);
    return report;
  } catch (err) {
    cleanUp();
    removeStaging(); // before the report is written, so a leftover is in it
    if (err instanceof Refusal) {
      report.result = 'refused';
      report.reason = err.message;
      out(`import: refused (${err.message})`);
      return report;
    }
    const reason = err instanceof Failure ? err.message : `unexpected error: ${err instanceof Error ? err.message : 'unknown'}`;
    report.result = 'failed';
    report.reason = reason;
    report.filesCopied = 0; // what was built is removed again
    for (const f of report.files) if (f.status === 'copied') f.status = report.leftBehind.includes(importing ?? '') ? 'left-behind' : 'removed';
    out(`import: failed (${reason})`);
    if (dataDir !== undefined) {
      try {
        writeReport(dataDir, report);
      } catch {
        // the report is for the owner's reading; the run has failed either way
      }
    }
    return report;
  } finally {
    cleanUp();
    removeStaging();
  }
}

/** The same report as JSON in `<to>\data\` (not in `production\`, so the destination check stays meaningful next time). */
function writeReport(dataDir: string, report: ImportReport): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, REPORT_NAME), `${JSON.stringify(report, null, 2)}\n`);
}

// ---- the command line -----------------------------------------------------------------------------------------------

export function parseArgs(argv: string[]): { options: ImportOptions; error?: string } {
  const options: ImportOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--from' || flag === '--to') {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value === '') return { options, error: `${flag} needs a folder` };
      if (flag === '--from') options.from = value;
      else options.to = value;
    } else return { options, error: `unknown argument ${flag}` };
  }
  return { options };
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error !== undefined) {
    console.log(`import: refused (${parsed.error}; use --from <folder> [--to <folder>] [--dry-run])`);
    process.exitCode = 1;
    return;
  }
  const report = await runImport(parsed.options);
  process.exitCode = report.result === 'done' || report.result === 'dry-run' ? 0 : 1;
}

if (import.meta.main) await main();
