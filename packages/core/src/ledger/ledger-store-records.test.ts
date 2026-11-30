/**
 * The ledger store's `records` table (step 6b; KaDesk's decision 22, schema version 2, now inside versions 3 to 5 of steps 7a, 7b-iii and 9c-iii): the migration from version 1
 * (straight to version 5), from version 2 and from version 3 with their backups, `addRecord`
 * (added / repeat / changed, every malformed input refused), the append-only triggers on `records`, `fillSubaccounts`, `latestRecordTimeMs`
 * and `recordCount`. Synthetic data only.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { LedgerStore } from './ledger-store';
import { ORDER_TABLES } from './order-events';
import { RECORD_KINDS } from './types';
import type { LedgerEnvironment, LedgerFillInput, LedgerRecordInput, RecordKind } from './types';

const tmp = useTempDir('improvedbroccoli-ledger-records-');
const opened: LedgerStore[] = [];

function open(environment: LedgerEnvironment = 'production'): LedgerStore {
  const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), environment);
  opened.push(store);
  return store;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const s of opened.splice(0)) s.close();
});

function rawDb(file = tmp.file('sub', 'ledger.db')): DatabaseSync {
  return new DatabaseSync(file);
}

function fill(tradeId: string, subaccount?: number): LedgerFillInput {
  return {
    source: 'feed',
    receivedAtMs: 1_800_000_000_900,
    fill: {
      tradeId,
      orderId: 'order-1',
      ticker: 'KXTEST-1',
      isTaker: true,
      outcomeSide: 'yes',
      yesPrice: 5000,
      count: 100,
      fee: 70,
      tsMs: 1_800_000_000_000,
      ...(subaccount === undefined ? {} : { subaccount }),
    },
    raw: '{"type":"fill"}',
  };
}

function rec(over: Partial<LedgerRecordInput> = {}): LedgerRecordInput {
  return { kind: 'deposit', key: 'dep-1', receivedAtMs: 1_800_000_001_000, raw: '{"id":"dep-1","status":"pending"}', ...over };
}

function names(db: DatabaseSync, type: 'table' | 'trigger' | 'index'): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").all(type) as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

const ORDER_TRIGGERS = ['order_events_no_update', 'order_events_no_delete', 'order_events_no_replace_id', 'order_events_commit_once'];

/** The `audit_log` table as version 5 makes it (a second opener's update, in the tests of a race). */
const AUDIT_TABLE_SQL = `CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER NOT NULL, source TEXT NOT NULL CHECK (source IN ('core','main')),
  kind TEXT NOT NULL CHECK (kind IN ('intent','cancel','lock','unlock','latch','rearm')), order_key TEXT, ticker TEXT, outcome TEXT NOT NULL,
  code TEXT, received_at_ms INTEGER NOT NULL);
CREATE INDEX audit_log_by_time ON audit_log (at_ms);`;
const AUDIT_TRIGGERS = ['audit_log_no_update', 'audit_log_no_delete', 'audit_log_no_replace_id'];

/** Takes a new file back from version 5 (before `audit_log`, step 9c-iii): its table, index and triggers are dropped. */
function dropAuditLog(db: DatabaseSync): void {
  for (const t of AUDIT_TRIGGERS) db.exec(`DROP TRIGGER ${t}`);
  db.exec('DROP TABLE audit_log'); // its index goes with it
}

/** Takes a new file back to version 2 (before `order_events`, step 7a, and so before `audit_log`): the tables, indexes and triggers are dropped. */
function dropOrderEvents(db: DatabaseSync): void {
  dropAuditLog(db);
  for (const t of ORDER_TRIGGERS) db.exec(`DROP TRIGGER ${t}`);
  db.exec('DROP TABLE order_events'); // its indexes go with it
}

/** Makes a version 1 file (the schema as it was before `records`) holding the given fills, by taking a new file back two versions. */
function makeV1(subaccounts: Array<number | undefined> = []): void {
  const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
  subaccounts.forEach((sub, i) => store.addFill(fill(`t-${i}`, sub)));
  store.close();
  const db = rawDb();
  dropOrderEvents(db);
  for (const t of ['records_no_update', 'records_no_delete', 'records_no_replace_id', 'records_once']) db.exec(`DROP TRIGGER ${t}`);
  db.exec('DROP TABLE records');
  db.exec("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
  db.close();
}

/**
 * Makes a version 2 file (the schema as it was before `order_events`) holding the given fills (the first of them with a conflicting copy
 * kept) and `records` rows, by taking a new file back a version.
 */
function makeV2(subaccounts: Array<number | undefined> = [], records = 0): void {
  const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
  subaccounts.forEach((sub, i) => store.addFill(fill(`t-${i}`, sub)));
  if (subaccounts.length > 0) {
    const copy = fill('t-0', subaccounts[0]);
    copy.fill.yesPrice = 4000;
    expect(store.addFill(copy)).toBe('conflict');
  }
  for (let i = 0; i < records; i += 1) store.addRecord(rec({ key: `dep-${i}`, raw: `{"i":${i}}` }));
  store.close();
  const db = rawDb();
  dropOrderEvents(db);
  db.exec("UPDATE meta SET value = '2' WHERE key = 'schema_version'");
  db.close();
}

function version(file = tmp.file('sub', 'ledger.db')): string {
  const db = rawDb(file);
  try {
    return (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value;
  } finally {
    db.close();
  }
}

const BACKUPS = (): string => tmp.file('sub', 'ledger-backups');

describe('a new file', () => {
  it('is version 5 with the records table, its indexes and its triggers, and the order_events and audit_log tables', () => {
    const store = open();
    expect(store.schemaVersion()).toBe(5);
    expect(store.quickCheck()).toBe(true);
    expect(existsSync(BACKUPS())).toBe(false);
    const db = rawDb();
    try {
      expect(names(db, 'table')).toEqual(['audit_log', 'fill_conflicts', 'fills', 'meta', 'order_events', 'records']);
      expect(names(db, 'trigger')).toEqual(expect.arrayContaining(ORDER_TRIGGERS));
      // (kind, record_key) is the prefix of the unique index, so it has no index of its own
      expect(names(db, 'index')).toEqual(expect.arrayContaining(['records_by_time']));
      expect(names(db, 'index')).not.toContain('records_by_key');
      expect(names(db, 'trigger')).toEqual(
        expect.arrayContaining(['records_no_update', 'records_no_delete', 'records_no_replace_id', 'records_once']),
      );
      const cols = (db.prepare("SELECT name FROM pragma_table_info('records')").all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toEqual(['id', 'kind', 'record_key', 'environment', 'subaccount', 'record_time_ms', 'received_at_ms', 'raw']);
    } finally {
      db.close();
    }
  });

  it('refuses a current-version file whose records table is missing', () => {
    open().close();
    const db = rawDb();
    db.exec('DROP TABLE records');
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be read');
  });

  it('refuses a file of version 6 as newer than this improvedbroccoli', () => {
    open().close();
    const db = rawDb();
    db.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file is newer than this improvedbroccoli');
  });
});

describe('the migration from version 1 (straight to version 5)', () => {
  it('backs the file up once, then makes version 5 with the fills unchanged', () => {
    makeV1([undefined, 3]);
    expect(version()).toBe('1');
    const store = open();
    expect(store.schemaVersion()).toBe(5);
    expect(store.fillCount()).toBe(2);
    expect(store.getFill('t-1')?.fill.subaccount).toBe(3);
    expect(store.recordCount()).toBe(0);
    expect(store.addRecord(rec())).toBe('added');
    store.close();

    const files = readdirSync(BACKUPS());
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^ledger-v1-before-v5-\d{8}T\d{6}Z\.db$/);
    const backup = rawDb(tmp.file('sub', 'ledger-backups', files[0] as string));
    try {
      expect((backup.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value).toBe('1');
      expect((backup.prepare('SELECT COUNT(*) AS n FROM fills').get() as { n: number }).n).toBe(2);
      expect(names(backup, 'table')).toEqual(['fill_conflicts', 'fills', 'meta']);
    } finally {
      backup.close();
    }
    const db = rawDb();
    try {
      expect(names(db, 'table')).toEqual(['audit_log', 'fill_conflicts', 'fills', 'meta', 'order_events', 'records']);
      expect(names(db, 'trigger')).toHaveLength(17);
      expect(names(db, 'trigger')).toEqual(expect.arrayContaining([...ORDER_TRIGGERS, ...AUDIT_TRIGGERS]));
    } finally {
      db.close();
    }
  });

  it('does not back up again when the file is already version 5', () => {
    makeV1([undefined]);
    open().close();
    open().close();
    expect(readdirSync(BACKUPS())).toHaveLength(1);
  });

  it('makes the triggers a version 1 file lacks, in the same update', () => {
    makeV1([undefined]);
    const db = rawDb();
    db.exec('DROP TRIGGER fills_no_replace');
    db.close();
    open().close();
    const after = rawDb();
    try {
      expect(names(after, 'trigger')).toHaveLength(17);
    } finally {
      after.close();
    }
  });

  it('keeps the newest 3 backups: the fourth removes the oldest', () => {
    makeV1([undefined]);
    mkdirSync(BACKUPS(), { recursive: true });
    const old = ['ledger-v1-before-v5-20200101T000000Z.db', 'ledger-v1-before-v5-20200102T000000Z.db', 'ledger-v1-before-v5-20200103T000000Z.db'];
    old.forEach((n, i) => {
      writeFileSync(tmp.file('sub', 'ledger-backups', n), 'old');
      const when = new Date(Date.UTC(2020, 0, 1 + i));
      utimesSync(tmp.file('sub', 'ledger-backups', n), when, when);
    });
    writeFileSync(tmp.file('sub', 'ledger-backups', 'notes.txt'), 'not a backup');
    open().close();
    const files = readdirSync(BACKUPS()).sort();
    expect(files).toHaveLength(4);
    expect(files).toContain('notes.txt');
    expect(files).not.toContain(old[0]);
    expect(files).toContain(old[1]);
    expect(files).toContain(old[2]);
    expect(files.filter((n) => n.startsWith('ledger-v1-before-v5-2')).length).toBe(3);
    expect(files.some((n) => n !== 'notes.txt' && !old.includes(n))).toBe(true);
  });

  it('refuses, changing nothing, when the backup cannot be written', () => {
    makeV1([undefined, undefined]);
    writeFileSync(BACKUPS(), 'a file where the folder should be');
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    expect(version()).toBe('1');
    const db = rawDb();
    try {
      expect(names(db, 'table')).toEqual(['fill_conflicts', 'fills', 'meta']);
      expect((db.prepare('SELECT COUNT(*) AS n FROM fills').get() as { n: number }).n).toBe(2);
    } finally {
      db.close();
    }
  });

  it('rolls back when the update fails: the file stays version 1 and the backup stays', () => {
    makeV1([undefined]);
    const db = rawDb();
    db.exec('CREATE TABLE records (x INTEGER)'); // makes the update's CREATE TABLE fail
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be updated');
    expect(version()).toBe('1');
    expect(readdirSync(BACKUPS())).toHaveLength(1);
    const after = rawDb();
    try {
      expect(names(after, 'trigger')).not.toContain('records_once');
    } finally {
      after.close();
    }
  });

  it('rolls back when a later statement fails: no records table is left, the file stays version 1', () => {
    makeV1([undefined]);
    const db = rawDb();
    db.exec('CREATE TABLE other (x INTEGER)');
    db.exec('CREATE INDEX records_by_time ON other (x)'); // the update's CREATE TABLE works, then its CREATE INDEX fails
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be updated');
    expect(version()).toBe('1');
    expect(readdirSync(BACKUPS())).toHaveLength(1);
    const after = rawDb();
    try {
      expect(names(after, 'table')).not.toContain('records');
      expect(names(after, 'trigger')).not.toContain('records_once');
    } finally {
      after.close();
    }
  });

  it('refuses a backup name already taken, deleting nothing of the other file, and the file stays version 1', () => {
    makeV1([undefined]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    mkdirSync(BACKUPS(), { recursive: true });
    const taken = tmp.file('sub', 'ledger-backups', 'ledger-v1-before-v5-20260101T000000Z.db');
    writeFileSync(taken, 'another opener backup');
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    expect(readFileSync(taken, 'utf8')).toBe('another opener backup');
    expect(readdirSync(BACKUPS())).toHaveLength(1);
    expect(version()).toBe('1');
  });

  it('refuses when VACUUM INTO fails, removing the empty file it made, and the file stays version 1', () => {
    makeV1([undefined]);
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('VACUUM')) throw new Error('disk full');
      return real.call(this, sql);
    });
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    vi.restoreAllMocks();
    expect(readdirSync(BACKUPS())).toEqual([]);
    expect(version()).toBe('1');
    const db = rawDb();
    try {
      expect(names(db, 'table')).not.toContain('records');
    } finally {
      db.close();
    }
  });

  it('removes a backup that fails its check, deletes no old backup, and the file stays version 1', () => {
    makeV1([undefined, undefined]);
    mkdirSync(BACKUPS(), { recursive: true });
    const old = tmp.file('sub', 'ledger-backups', 'ledger-v1-before-v5-20200101T000000Z.db');
    writeFileSync(old, 'old');
    // VACUUM INTO does nothing, so the empty file made for it has no fills: the check fails
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('VACUUM')) return { run: () => ({ changes: 0, lastInsertRowid: 0 }) } as unknown as ReturnType<typeof real>;
      return real.call(this, sql);
    });
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    vi.restoreAllMocks();
    expect(readdirSync(BACKUPS())).toEqual(['ledger-v1-before-v5-20200101T000000Z.db']);
    expect(version()).toBe('1');
  });

  it('removes a backup that holds fewer fills than the live file, though its quick check passes', () => {
    makeV1([undefined, undefined]);
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = real.call(this, sql);
      if (!sql.startsWith('VACUUM')) return statement;
      return {
        run: (target: string) => {
          const result = statement.run(target);
          const copy = new DatabaseSync(target); // a good copy that then loses a fill
          try {
            copy.exec('DROP TRIGGER fills_no_delete');
            copy.exec("DELETE FROM fills WHERE trade_id = 't-0'");
          } finally {
            copy.close();
          }
          return result;
        },
      } as unknown as ReturnType<typeof real>;
    });
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    vi.restoreAllMocks();
    expect(readdirSync(BACKUPS())).toEqual([]);
    expect(version()).toBe('1');
  });

  it('removes a backup that fails its quick check, though it holds every fill', () => {
    makeV1([undefined, undefined]);
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'PRAGMA quick_check') return { all: () => [{ quick_check: '*** in database main ***' }] } as unknown as ReturnType<typeof real>;
      return real.call(this, sql);
    });
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    vi.restoreAllMocks();
    expect(readdirSync(BACKUPS())).toEqual([]);
    expect(version()).toBe('1');
  });

  it('opens the backup read-only to check it', () => {
    makeV1([undefined]);
    const real = DatabaseSync.prototype.prepare;
    let writable: boolean | undefined;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'PRAGMA quick_check') {
        // only the backup's check runs this statement: try a write on that connection
        try {
          this.exec('CREATE TABLE probe (x INTEGER)');
          writable = true;
        } catch {
          writable = false;
        }
      }
      return real.call(this, sql);
    });
    expect(open().schemaVersion()).toBe(5);
    vi.restoreAllMocks();
    expect(writable).toBe(false);
  });

  it('reads the version again before the backup: a file another opener updated meanwhile gets no second backup', () => {
    makeV1([undefined]);
    const real = DatabaseSync.prototype.prepare;
    const versionSql = "SELECT value FROM meta WHERE key = 'schema_version'";
    let seen = 0;
    let racing = false;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (!racing && sql === versionSql) {
        seen += 1;
        // the 1st is open's read of the version, the 2nd the migration's re-read: another opener updates the file just before it
        if (seen === 2) {
          racing = true;
          try {
            LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production').close();
          } finally {
            racing = false;
          }
        }
      }
      return real.call(this, sql);
    });
    const store = open();
    vi.restoreAllMocks();
    expect(seen).toBeGreaterThanOrEqual(2);
    expect(store.schemaVersion()).toBe(5);
    expect(readdirSync(BACKUPS())).toHaveLength(1);
  });

  it('ignores a delete that fails while pruning: the file is still updated', () => {
    makeV1([undefined]);
    mkdirSync(BACKUPS(), { recursive: true });
    const stuck = 'ledger-v1-before-v5-20200101T000000Z.db';
    mkdirSync(tmp.file('sub', 'ledger-backups', stuck)); // a directory can't be deleted as a file
    ['ledger-v1-before-v5-20200102T000000Z.db', 'ledger-v1-before-v5-20200103T000000Z.db'].forEach((n, i) => {
      writeFileSync(tmp.file('sub', 'ledger-backups', n), 'old');
      const when = new Date(Date.UTC(2020, 0, 2 + i));
      utimesSync(tmp.file('sub', 'ledger-backups', n), when, when);
    });
    const early = new Date(Date.UTC(2020, 0, 1));
    utimesSync(tmp.file('sub', 'ledger-backups', stuck), early, early);
    const store = open();
    expect(store.schemaVersion()).toBe(5);
    expect(readdirSync(BACKUPS())).toContain(stuck);
  });

  it('prunes only after the update commits: a failed update deletes no old backup', () => {
    makeV1([undefined]);
    mkdirSync(BACKUPS(), { recursive: true });
    const old = ['ledger-v1-before-v5-20200101T000000Z.db', 'ledger-v1-before-v5-20200102T000000Z.db', 'ledger-v1-before-v5-20200103T000000Z.db'];
    old.forEach((n, i) => {
      writeFileSync(tmp.file('sub', 'ledger-backups', n), 'old');
      const when = new Date(Date.UTC(2020, 0, 1 + i));
      utimesSync(tmp.file('sub', 'ledger-backups', n), when, when);
    });
    const db = rawDb();
    db.exec('CREATE TABLE records (x INTEGER)');
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be updated');
    const files = readdirSync(BACKUPS());
    expect(files).toHaveLength(4);
    for (const n of old) expect(files).toContain(n);
    expect(version()).toBe('1');
  });
});

describe('the update from version 2 to version 5 (steps 7a, 7b-iii and 9c-iii)', () => {
  function count(db: DatabaseSync, table: string): number {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }
  /** Every row of the tables version 2 had, as text, to compare before and after. */
  function held(file = tmp.file('sub', 'ledger.db')): string {
    const db = rawDb(file);
    try {
      return JSON.stringify(
        ['fills', 'fill_conflicts', 'records'].map((t) => (db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() as unknown[]).map((r) => ({ ...(r as object) }))),
      );
    } finally {
      db.close();
    }
  }
  function oldBackups(names: string[]): void {
    mkdirSync(BACKUPS(), { recursive: true });
    names.forEach((n, i) => {
      writeFileSync(tmp.file('sub', 'ledger-backups', n), 'old');
      const when = new Date(Date.UTC(2020, 0, 1 + i));
      utimesSync(tmp.file('sub', 'ledger-backups', n), when, when);
    });
  }

  it('backs the file up (fills, kept copies and records), then makes order_events and its triggers, the rows unchanged', () => {
    makeV2([undefined, 3], 3);
    expect(version()).toBe('2');
    const before = held();
    const store = open();
    expect(store.schemaVersion()).toBe(5);
    expect(store.quickCheck()).toBe(true);
    expect(store.fillCount()).toBe(2);
    expect(store.recordCount()).toBe(3);
    expect(store.getFill('t-1')?.fill.subaccount).toBe(3);
    store.close();
    expect(held()).toBe(before);

    const files = readdirSync(BACKUPS());
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^ledger-v2-before-v5-\d{8}T\d{6}Z\.db$/);
    const backupFile = tmp.file('sub', 'ledger-backups', files[0] as string);
    const backup = rawDb(backupFile);
    try {
      expect((backup.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value).toBe('2');
      expect(names(backup, 'table')).toEqual(['fill_conflicts', 'fills', 'meta', 'records']);
      expect(count(backup, 'fills')).toBe(2);
      expect(count(backup, 'fill_conflicts')).toBe(1);
      expect(count(backup, 'records')).toBe(3);
    } finally {
      backup.close();
    }
    expect(held(backupFile)).toBe(before);

    const db = rawDb();
    try {
      expect((db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value).toBe('5');
      expect(names(db, 'table')).toEqual(['audit_log', 'fill_conflicts', 'fills', 'meta', 'order_events', 'records']);
      expect(names(db, 'trigger')).toHaveLength(17);
      expect(names(db, 'trigger')).toEqual(expect.arrayContaining([...ORDER_TRIGGERS, ...AUDIT_TRIGGERS]));
      expect(names(db, 'index')).toEqual(expect.arrayContaining(['order_events_one_commit', 'order_events_by_key', 'order_events_by_date', 'audit_log_by_time']));
      expect(count(db, 'order_events')).toBe(0);
      // the new triggers are live
      db.exec("INSERT INTO order_events (order_key, environment, kind, at_ms) VALUES ('k', 'production', 'committed', 1)");
      expect(() => db.exec('DELETE FROM order_events')).toThrow('the ledger is append-only');
    } finally {
      db.close();
    }
  });

  it('does not back up again once the file is version 5', () => {
    makeV2([undefined], 1);
    open().close();
    open().close();
    expect(readdirSync(BACKUPS())).toHaveLength(1);
  });

  it('makes the triggers a version 2 file lacks, in the same update', () => {
    makeV2([undefined], 1);
    const db = rawDb();
    db.exec('DROP TRIGGER fills_no_replace');
    db.exec('DROP TRIGGER records_once');
    db.close();
    open().close();
    const after = rawDb();
    try {
      expect(names(after, 'trigger')).toHaveLength(17);
    } finally {
      after.close();
    }
  });

  it('keeps the newest 3 backups, of either earlier version: the update removes the oldest', () => {
    makeV2([undefined], 1);
    const old = ['ledger-v1-before-v5-20200101T000000Z.db', 'ledger-v2-before-v5-20200102T000000Z.db', 'ledger-v2-before-v5-20200103T000000Z.db'];
    oldBackups(old);
    open().close();
    const files = readdirSync(BACKUPS()).sort();
    expect(files).toHaveLength(3);
    expect(files).not.toContain(old[0]);
    expect(files).toContain(old[1]);
    expect(files).toContain(old[2]);
  });

  it('refuses a version 2 file whose records table is missing, changing nothing and making no backup', () => {
    makeV2([undefined], 1);
    const db = rawDb();
    db.exec('DROP TABLE records');
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be read');
    expect(version()).toBe('2');
    expect(existsSync(BACKUPS())).toBe(false);
  });

  it('refuses a version 2 file recorded as demo, with no backup', () => {
    makeV2([undefined], 1);
    const raw = rawDb();
    raw.exec("UPDATE meta SET value = 'demo' WHERE key = 'environment'");
    raw.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file belongs to the other environment');
    expect(version()).toBe('2');
    expect(existsSync(BACKUPS())).toBe(false);
  });

  it('refuses, changing nothing, when the backup cannot be written', () => {
    makeV2([undefined, undefined], 2);
    const before = held();
    writeFileSync(BACKUPS(), 'a file where the folder should be');
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    expect(version()).toBe('2');
    const db = rawDb();
    try {
      expect(names(db, 'table')).toEqual(['fill_conflicts', 'fills', 'meta', 'records']);
    } finally {
      db.close();
    }
    expect(held()).toBe(before);
  });

  it('removes a backup that holds fewer records than the live file, though its quick check and fills match, and the file stays version 2', () => {
    makeV2([undefined, undefined], 3);
    oldBackups(['ledger-v1-before-v5-20200101T000000Z.db']);
    const before = held();
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = real.call(this, sql);
      if (!sql.startsWith('VACUUM')) return statement;
      return {
        run: (target: string) => {
          const result = statement.run(target);
          const copy = new DatabaseSync(target); // a good copy that then loses a record
          try {
            copy.exec('DROP TRIGGER records_no_delete');
            copy.exec("DELETE FROM records WHERE record_key = 'dep-0'");
          } finally {
            copy.close();
          }
          return result;
        },
      } as unknown as ReturnType<typeof real>;
    });
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    vi.restoreAllMocks();
    expect(readdirSync(BACKUPS())).toEqual(['ledger-v1-before-v5-20200101T000000Z.db']);
    expect(version()).toBe('2');
    expect(held()).toBe(before);
    const db = rawDb();
    try {
      expect(names(db, 'table')).not.toContain('order_events');
    } finally {
      db.close();
    }
  });

  it('removes a backup that holds fewer kept copies than the live file, and the file stays version 2', () => {
    makeV2([undefined, undefined], 1);
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = real.call(this, sql);
      if (!sql.startsWith('VACUUM')) return statement;
      return {
        run: (target: string) => {
          const result = statement.run(target);
          const copy = new DatabaseSync(target);
          try {
            copy.exec('DROP TRIGGER fill_conflicts_no_delete');
            copy.exec('DELETE FROM fill_conflicts');
          } finally {
            copy.close();
          }
          return result;
        },
      } as unknown as ReturnType<typeof real>;
    });
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    vi.restoreAllMocks();
    expect(readdirSync(BACKUPS())).toEqual([]);
    expect(version()).toBe('2');
  });

  it('another opener that updates the file to version 5 after the backup is made: the update makes nothing again, and the open succeeds', () => {
    makeV2([undefined], 1);
    const real = DatabaseSync.prototype.exec;
    let updatedElsewhere = false;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string): void {
      if (sql === 'BEGIN IMMEDIATE' && !updatedElsewhere) {
        updatedElsewhere = true; // the update's own lock is about to be taken: the other opener got there first
        const other = rawDb();
        try {
          other.exec(ORDER_TABLES);
          other.exec(AUDIT_TABLE_SQL);
          other.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
        } finally {
          other.close();
        }
      }
      real.call(this, sql);
    });
    const store = open();
    vi.restoreAllMocks();
    expect(updatedElsewhere).toBe(true);
    expect(store.schemaVersion()).toBe(5);
    store.close();
    expect(version()).toBe('5');
    const db = rawDb();
    try {
      expect(names(db, 'table')).toEqual(['audit_log', 'fill_conflicts', 'fills', 'meta', 'order_events', 'records']);
      expect(names(db, 'trigger')).toHaveLength(17);
    } finally {
      db.close();
    }
  });

  it('rolls back when the update fails: the file stays version 2, its rows unchanged, and the backup stays', () => {
    makeV2([undefined], 2);
    const db = rawDb();
    db.exec('CREATE TABLE order_events (x INTEGER)'); // makes the update's CREATE TABLE fail
    db.close();
    const before = held();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be updated');
    expect(version()).toBe('2');
    const files = readdirSync(BACKUPS());
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^ledger-v2-before-v5-/);
    expect(held()).toBe(before);
    const after = rawDb();
    try {
      expect(names(after, 'trigger')).not.toContain('order_events_commit_once');
    } finally {
      after.close();
    }
  });

  it('prunes only after the update commits: a failed update deletes no old backup', () => {
    makeV2([undefined], 1);
    const old = ['ledger-v1-before-v5-20200101T000000Z.db', 'ledger-v2-before-v5-20200102T000000Z.db', 'ledger-v2-before-v5-20200103T000000Z.db'];
    oldBackups(old);
    const db = rawDb();
    db.exec('CREATE TABLE order_events (x INTEGER)');
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be updated');
    const files = readdirSync(BACKUPS());
    expect(files).toHaveLength(4);
    for (const n of old) expect(files).toContain(n);
    expect(version()).toBe('2');
  });
});

describe('the update from version 3 to version 5 (steps 7b-iii and 9c-iii)', () => {
  const ORDER_ROW = "INSERT INTO order_events (order_key, environment, kind, at_ms) VALUES ('k', 'production', 'committed', 1)";
  const BLOCK_VERSION = "CREATE TRIGGER block_version BEFORE UPDATE ON meta BEGIN SELECT RAISE(ABORT, 'blocked'); END";

  function count(db: DatabaseSync, table: string): number {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }
  /** Every row of the tables version 3 had, as text, to compare before and after. */
  function held(file = tmp.file('sub', 'ledger.db')): string {
    const db = rawDb(file);
    try {
      return JSON.stringify(
        ['fills', 'fill_conflicts', 'records', 'order_events'].map((t) =>
          (db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() as unknown[]).map((r) => ({ ...(r as object) })),
        ),
      );
    } finally {
      db.close();
    }
  }
  function oldBackups(names: string[]): void {
    mkdirSync(BACKUPS(), { recursive: true });
    names.forEach((n, i) => {
      writeFileSync(tmp.file('sub', 'ledger-backups', n), 'old');
      const when = new Date(Date.UTC(2020, 0, 1 + i));
      utimesSync(tmp.file('sub', 'ledger-backups', n), when, when);
    });
  }
  /**
   * Makes a version 3 file (version 4 adds no table, so only its version number is taken back) holding the given fills (the first of them
   * with a conflicting copy kept), `records` rows and one `order_events` row.
   */
  function makeV3(subaccounts: Array<number | undefined> = [], records = 0): void {
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    subaccounts.forEach((sub, i) => store.addFill(fill(`t-${i}`, sub)));
    if (subaccounts.length > 0) {
      const copy = fill('t-0', subaccounts[0]);
      copy.fill.yesPrice = 4000;
      expect(store.addFill(copy)).toBe('conflict');
    }
    for (let i = 0; i < records; i += 1) store.addRecord(rec({ key: `dep-${i}`, raw: `{"i":${i}}` }));
    store.close();
    const db = rawDb();
    dropAuditLog(db);
    db.exec(ORDER_ROW);
    db.exec("UPDATE meta SET value = '3' WHERE key = 'schema_version'");
    db.close();
  }

  it('backs the file up (fills, kept copies, records and orders), then makes audit_log and sets version 5, the rows unchanged', () => {
    makeV3([undefined, 3], 3);
    expect(version()).toBe('3');
    const before = held();
    const store = open();
    expect(store.schemaVersion()).toBe(5);
    expect(store.quickCheck()).toBe(true);
    expect(store.fillCount()).toBe(2);
    expect(store.recordCount()).toBe(3);
    store.close();
    expect(held()).toBe(before);

    const files = readdirSync(BACKUPS());
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^ledger-v3-before-v5-\d{8}T\d{6}Z\.db$/);
    const backupFile = tmp.file('sub', 'ledger-backups', files[0] as string);
    const backup = rawDb(backupFile);
    try {
      expect((backup.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value).toBe('3');
      expect(names(backup, 'table')).toEqual(['fill_conflicts', 'fills', 'meta', 'order_events', 'records']);
      expect(count(backup, 'fills')).toBe(2);
      expect(count(backup, 'fill_conflicts')).toBe(1);
      expect(count(backup, 'records')).toBe(3);
      expect(count(backup, 'order_events')).toBe(1);
    } finally {
      backup.close();
    }
    expect(held(backupFile)).toBe(before);

    const db = rawDb();
    try {
      expect((db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value).toBe('5');
      expect(names(db, 'table')).toEqual(['audit_log', 'fill_conflicts', 'fills', 'meta', 'order_events', 'records']);
      expect(names(db, 'trigger')).toHaveLength(17);
      expect(count(db, 'order_events')).toBe(1);
      expect(count(db, 'audit_log')).toBe(0);
      expect(() => db.exec('DELETE FROM order_events')).toThrow('the ledger is append-only');
    } finally {
      db.close();
    }
  });

  it('does not back up again once the file is version 5', () => {
    makeV3([undefined], 1);
    open().close();
    open().close();
    expect(readdirSync(BACKUPS())).toHaveLength(1);
  });

  it('makes a trigger a version 3 file lacks, in the same update', () => {
    makeV3([undefined], 1);
    const db = rawDb();
    db.exec('DROP TRIGGER fills_no_replace');
    db.close();
    open().close();
    const after = rawDb();
    try {
      expect(names(after, 'trigger')).toHaveLength(17);
    } finally {
      after.close();
    }
  });

  it('keeps the newest 3 backups, of any earlier version: the update removes the oldest', () => {
    makeV3([undefined], 1);
    const old = ['ledger-v1-before-v5-20200101T000000Z.db', 'ledger-v2-before-v5-20200102T000000Z.db', 'ledger-v3-before-v5-20200103T000000Z.db'];
    oldBackups(old);
    open().close();
    const files = readdirSync(BACKUPS()).sort();
    expect(files).toHaveLength(3);
    expect(files).not.toContain(old[0]);
    expect(files).toContain(old[1]);
    expect(files).toContain(old[2]);
  });

  it('refuses a version 3 file whose order_events table is missing, changing nothing and making no backup', () => {
    makeV3([undefined], 1);
    const db = rawDb();
    for (const t of ORDER_TRIGGERS) db.exec(`DROP TRIGGER ${t}`);
    db.exec('DROP TABLE order_events');
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be read');
    expect(version()).toBe('3');
    expect(existsSync(BACKUPS())).toBe(false);
  });

  it('refuses a version 3 file recorded as demo, with no backup', () => {
    makeV3([undefined], 1);
    const raw = rawDb();
    raw.exec("UPDATE meta SET value = 'demo' WHERE key = 'environment'");
    raw.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file belongs to the other environment');
    expect(version()).toBe('3');
    expect(existsSync(BACKUPS())).toBe(false);
  });

  it('refuses, changing nothing, when the backup cannot be written', () => {
    makeV3([undefined, undefined], 2);
    const before = held();
    writeFileSync(BACKUPS(), 'a file where the folder should be');
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    expect(version()).toBe('3');
    expect(held()).toBe(before);
  });

  it('removes a backup that holds fewer orders than the live file, though its quick check, fills and records match, and the file stays version 3', () => {
    makeV3([undefined, undefined], 3);
    oldBackups(['ledger-v1-before-v5-20200101T000000Z.db']);
    const before = held();
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = real.call(this, sql);
      if (!sql.startsWith('VACUUM')) return statement;
      return {
        run: (target: string) => {
          const result = statement.run(target);
          const copy = new DatabaseSync(target); // a good copy that then loses an order row
          try {
            copy.exec('DROP TRIGGER order_events_no_delete');
            copy.exec('DELETE FROM order_events');
          } finally {
            copy.close();
          }
          return result;
        },
      } as unknown as ReturnType<typeof real>;
    });
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    vi.restoreAllMocks();
    expect(readdirSync(BACKUPS())).toEqual(['ledger-v1-before-v5-20200101T000000Z.db']);
    expect(version()).toBe('3');
    expect(held()).toBe(before);
  });

  it('removes a backup that holds fewer records than the live file, and the file stays version 3', () => {
    makeV3([undefined], 3);
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = real.call(this, sql);
      if (!sql.startsWith('VACUUM')) return statement;
      return {
        run: (target: string) => {
          const result = statement.run(target);
          const copy = new DatabaseSync(target);
          try {
            copy.exec('DROP TRIGGER records_no_delete');
            copy.exec("DELETE FROM records WHERE record_key = 'dep-0'");
          } finally {
            copy.close();
          }
          return result;
        },
      } as unknown as ReturnType<typeof real>;
    });
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be backed up before its update');
    vi.restoreAllMocks();
    expect(readdirSync(BACKUPS())).toEqual([]);
    expect(version()).toBe('3');
  });

  it('another opener that updates the file to version 5 after the backup is made: the update makes nothing again, and the open succeeds', () => {
    makeV3([undefined], 1);
    const real = DatabaseSync.prototype.exec;
    let updatedElsewhere = false;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string): void {
      if (sql === 'BEGIN IMMEDIATE' && !updatedElsewhere) {
        updatedElsewhere = true; // the update's own lock is about to be taken: the other opener got there first
        const other = rawDb();
        try {
          other.exec(AUDIT_TABLE_SQL);
          other.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
        } finally {
          other.close();
        }
      }
      real.call(this, sql);
    });
    const store = open();
    vi.restoreAllMocks();
    expect(updatedElsewhere).toBe(true);
    expect(store.schemaVersion()).toBe(5);
    store.close();
    expect(version()).toBe('5');
    expect(readdirSync(BACKUPS())).toHaveLength(1);
  });

  it('rolls back when the update fails: the file stays version 3, its rows unchanged, nothing the update made is left, and the backup stays', () => {
    makeV3([undefined], 2);
    const db = rawDb();
    db.exec('DROP TRIGGER fills_no_replace'); // the update makes it again, before it sets the version
    db.exec(BLOCK_VERSION); // makes the update's last statement fail
    db.close();
    const before = held();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be updated');
    expect(version()).toBe('3');
    const files = readdirSync(BACKUPS());
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^ledger-v3-before-v5-/);
    expect(held()).toBe(before);
    const after = rawDb();
    try {
      expect(names(after, 'trigger')).not.toContain('fills_no_replace');
      expect(names(after, 'table')).not.toContain('audit_log');
    } finally {
      after.close();
    }
  });

  it('prunes only after the update commits: a failed update deletes no old backup', () => {
    makeV3([undefined], 1);
    const old = ['ledger-v1-before-v5-20200101T000000Z.db', 'ledger-v2-before-v5-20200102T000000Z.db', 'ledger-v3-before-v5-20200103T000000Z.db'];
    oldBackups(old);
    const db = rawDb();
    db.exec(BLOCK_VERSION);
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be updated');
    const files = readdirSync(BACKUPS());
    expect(files).toHaveLength(4);
    for (const n of old) expect(files).toContain(n);
    expect(version()).toBe('3');
  });
});

describe('addRecord', () => {
  for (const kind of RECORD_KINDS) {
    it(`${kind}: added, then repeat, then changed, with the versions kept in order`, () => {
      const store = open();
      const a = '{"v":1}';
      const b = '{"v":2}';
      expect(store.addRecord(rec({ kind, key: 'k', raw: a, receivedAtMs: 10 }))).toBe('added');
      expect(store.addRecord(rec({ kind, key: 'k', raw: a, receivedAtMs: 20 }))).toBe('repeat');
      expect(store.addRecord(rec({ kind, key: 'k', raw: b, receivedAtMs: 30 }))).toBe('changed');
      expect(store.addRecord(rec({ kind, key: 'k', raw: a, receivedAtMs: 40 }))).toBe('repeat');
      expect(store.addRecord(rec({ kind, key: 'k', raw: b, receivedAtMs: 50 }))).toBe('repeat');
      expect(store.getRecordVersions(kind, 'k')).toEqual([
        { kind, key: 'k', environment: 'production', receivedAtMs: 10, raw: a },
        { kind, key: 'k', environment: 'production', receivedAtMs: 30, raw: b },
      ]);
      expect(store.recordCount(kind)).toBe(2);
    });
  }

  it('keeps the same key of different kinds apart, and takes the environment from the store', () => {
    const store = open('production');
    expect(store.addRecord(rec({ kind: 'deposit', key: 'x' }))).toBe('added');
    expect(store.addRecord(rec({ kind: 'withdrawal', key: 'x' }))).toBe('added');
    expect(store.getRecordVersions('deposit', 'x')[0]?.environment).toBe('production');
    expect(store.getRecordVersions('credit', 'x')).toEqual([]);
    // the same raw text under the same key of another kind is kept as its own record (records_once is per kind)
    expect(store.getRecordVersions('withdrawal', 'x')).toHaveLength(1);
    expect(store.recordCount()).toBe(2);
    const db = rawDb();
    try {
      expect((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(2);
    } finally {
      db.close();
    }
  });

  it('calls the first version of another key added, not changed', () => {
    const store = open();
    expect(store.addRecord(rec({ key: 'a' }))).toBe('added');
    expect(store.addRecord(rec({ key: 'b' }))).toBe('added');
    expect(store.addRecord(rec({ key: 'a', raw: '{"v":2}' }))).toBe('changed');
  });

  it('holds the write lock from the start: no other connection can write while its checks run', () => {
    const store = open();
    const other = rawDb();
    let blocked: boolean | undefined;
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = real.call(this, sql);
      if (!sql.startsWith('SELECT EXISTS')) return statement;
      return {
        get: (...params: unknown[]) => {
          const row = statement.get(...(params as Array<string>));
          if (blocked === undefined) {
            try {
              other.exec("INSERT INTO records (kind, record_key, environment, received_at_ms, raw) VALUES ('deposit','raced','production',1,'{}')");
              blocked = false;
            } catch {
              blocked = true;
            }
          }
          return row;
        },
      } as unknown as ReturnType<typeof real>;
    });
    try {
      expect(store.addRecord(rec())).toBe('added');
      expect(blocked).toBe(true);
    } finally {
      other.close();
    }
    vi.restoreAllMocks();
    expect(store.recordCount()).toBe(1);
  });

  it('rolls back a failed write: the lock is released and the store takes the next record', () => {
    const store = open();
    const real = DatabaseSync.prototype.prepare;
    let failed = false;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (!failed && sql.startsWith('INSERT INTO records')) {
        failed = true;
        throw new Error('disk full');
      }
      return real.call(this, sql);
    });
    expect(() => store.addRecord(rec())).toThrow('disk full');
    vi.restoreAllMocks();
    expect(store.recordCount()).toBe(0);
    expect(store.addRecord(rec())).toBe('added');
    expect(store.recordCount()).toBe(1);
  });

  it('round-trips the subaccount and the record time, and leaves them out when absent', () => {
    const store = open();
    store.addRecord(rec({ key: 'with', subaccount: 5, recordTimeMs: 1_700_000_000_000 }));
    store.addRecord(rec({ key: 'zero', subaccount: 0, recordTimeMs: 0 }));
    store.addRecord(rec({ key: 'without' }));
    expect(store.getRecordVersions('deposit', 'with')[0]).toMatchObject({ subaccount: 5, recordTimeMs: 1_700_000_000_000 });
    expect(store.getRecordVersions('deposit', 'zero')[0]).toMatchObject({ subaccount: 0, recordTimeMs: 0 });
    const without = store.getRecordVersions('deposit', 'without')[0] as unknown as Record<string, unknown>;
    expect('subaccount' in without).toBe(false);
    expect('recordTimeMs' in without).toBe(false);
  });

  it('keeps the raw text exactly as received', () => {
    const store = open();
    const raw = '{ "id" : "dep-1",\n  "amount":  100.50 , "note":"é" }';
    store.addRecord(rec({ raw }));
    expect(store.getRecordVersions('deposit', 'dep-1')[0]?.raw).toBe(raw);
  });

  it('keeps the records when the file is reopened', () => {
    open().addRecord(rec());
    opened.splice(0).forEach((s) => s.close());
    const again = open();
    expect(again.recordCount()).toBe(1);
    expect(again.addRecord(rec())).toBe('repeat');
  });

  it('accepts the limits: a 300-character key, subaccount 63, and a raw of 65,536 characters', () => {
    const store = open();
    const raw = JSON.stringify({ pad: 'x'.repeat(65_536 - 10) });
    expect(raw.length).toBe(65_536);
    expect(store.addRecord(rec({ key: 'k'.repeat(300), subaccount: 63, raw }))).toBe('added');
  });

  const malformed: Array<[string, unknown]> = [
    ['not an object', 'text'],
    ['null', null],
    ['an unknown kind', rec({ kind: 'fill' as RecordKind })],
    ['no kind', { ...rec(), kind: undefined }],
    ['an empty key', rec({ key: '' })],
    ['a key of 301 characters', rec({ key: 'k'.repeat(301) })],
    ['a key that is not a string', { ...rec(), key: 7 }],
    ['a subaccount of -1', rec({ subaccount: -1 })],
    ['a subaccount of 64', rec({ subaccount: 64 })],
    ['a fractional subaccount', rec({ subaccount: 1.5 })],
    ['a subaccount that is a string', { ...rec(), subaccount: '1' }],
    ['a null subaccount', { ...rec(), subaccount: null }],
    ['a negative record time', rec({ recordTimeMs: -1 })],
    ['a fractional record time', rec({ recordTimeMs: 1.5 })],
    ['an unsafe record time', rec({ recordTimeMs: 2 ** 53 })],
    ['a record time of NaN', rec({ recordTimeMs: NaN })],
    ['a null record time', { ...rec(), recordTimeMs: null }],
    ['no receivedAtMs', { ...rec(), receivedAtMs: undefined }],
    ['a fractional receivedAtMs', rec({ receivedAtMs: 1.5 })],
    ['an unsafe receivedAtMs', rec({ receivedAtMs: 2 ** 53 })],
    ['a receivedAtMs that is a string', { ...rec(), receivedAtMs: '1' }],
    ['an empty raw', rec({ raw: '' })],
    ['a raw of 65,537 characters', rec({ raw: JSON.stringify({ pad: 'x'.repeat(65_537 - 10) }) })],
    ['a raw that is not a string', { ...rec(), raw: {} }],
    ['a raw that is not JSON', rec({ raw: 'not json' })],
    ['a raw that is JSON null', rec({ raw: 'null' })],
    ['a raw that is a JSON array', rec({ raw: '[1]' })],
    ['a raw that is a JSON string', rec({ raw: '"text"' })],
    ['a raw that is a JSON number', rec({ raw: '5' })],
  ];
  for (const [name, input] of malformed) {
    it(`refuses ${name}, writing nothing`, () => {
      const store = open();
      expect(() => store.addRecord(input as LedgerRecordInput)).toThrow('a record could not be read');
      expect(store.recordCount()).toBe(0);
      // and the store is still usable (no transaction left open)
      expect(store.addRecord(rec())).toBe('added');
    });
  }
});

describe('the records table is append-only', () => {
  it('aborts UPDATE and DELETE', () => {
    const store = open();
    store.addRecord(rec());
    const db = rawDb();
    try {
      expect(() => db.exec("UPDATE records SET raw = '{}'")).toThrow('the ledger is append-only');
      expect(() => db.exec('DELETE FROM records')).toThrow('the ledger is append-only');
    } finally {
      db.close();
    }
    expect(store.recordCount()).toBe(1);
  });

  it('cannot lose a row to INSERT OR REPLACE: the same version is ignored, an explicit id aborts', () => {
    const store = open();
    store.addRecord(rec());
    const db = rawDb();
    try {
      const cols = 'kind, record_key, environment, received_at_ms, raw';
      const idBefore = (db.prepare('SELECT id FROM records').get() as { id: number }).id;
      db.exec(`INSERT OR REPLACE INTO records (${cols}) SELECT ${cols} FROM records`);
      expect((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(1);
      // the row is the original one, not deleted and made again under a new id
      expect((db.prepare('SELECT id FROM records').all() as Array<{ id: number }>).map((r) => r.id)).toEqual([idBefore]);
      // a plain INSERT of a version already kept succeeds (ignored) and writes nothing
      expect(() => db.exec(`INSERT INTO records (${cols}) SELECT ${cols} FROM records`)).not.toThrow();
      expect((db.prepare('SELECT id FROM records').all() as Array<{ id: number }>).map((r) => r.id)).toEqual([idBefore]);
      expect(() =>
        db.exec(`INSERT OR REPLACE INTO records (id, ${cols}) VALUES (1, 'deposit', 'other', 'production', 1, '{"a":1}')`),
      ).toThrow('the ledger is append-only');
    } finally {
      db.close();
    }
    expect(store.recordCount()).toBe(1);
    expect(store.getRecordVersions('deposit', 'dep-1')[0]?.raw).toBe('{"id":"dep-1","status":"pending"}');
  });

  it('refuses a row of an unknown environment by the column check', () => {
    open();
    const db = rawDb();
    try {
      expect(() => db.exec("INSERT INTO records (kind, record_key, environment, received_at_ms, raw) VALUES ('deposit','k','staging',1,'{}')")).toThrow();
    } finally {
      db.close();
    }
  });
});

describe('fillSubaccounts', () => {
  it('is [0] with no fills', () => {
    expect(open().fillSubaccounts()).toEqual([0]);
  });

  it('counts a fill naming no subaccount as 0', () => {
    const store = open();
    store.addFill(fill('a'));
    expect(store.fillSubaccounts()).toEqual([0]);
  });

  it('lists the distinct subaccounts ascending, and always 0', () => {
    const store = open();
    store.addFill(fill('a', 3));
    store.addFill(fill('b', 1));
    store.addFill(fill('c', 3));
    store.addFill(fill('d', 12));
    expect(store.fillSubaccounts()).toEqual([0, 1, 3, 12]);
    store.addFill(fill('e'));
    expect(store.fillSubaccounts()).toEqual([0, 1, 3, 12]);
  });

  it('counts a NULL subaccount of a fill as 0, once, beside a fill that names 0', () => {
    const store = open();
    store.addFill(fill('a'));
    store.addFill(fill('b', 0));
    expect(store.fillSubaccounts()).toEqual([0]);
    store.addFill(fill('c', 2));
    expect(store.fillSubaccounts()).toEqual([0, 2]);
  });

  it('counts a NULL subaccount of a kept copy as 0, once', () => {
    const store = open();
    store.addFill(fill('a', 1));
    store.addFill(fill('b', 0));
    const copy = fill('a'); // names no subaccount and differs in the price: a conflict row with a NULL subaccount
    copy.fill.yesPrice = 4000;
    expect(store.addFill(copy)).toBe('conflict');
    expect(store.fillSubaccounts()).toEqual([0, 1]);
  });

  it('asks for the subaccounts in order (a UNION need not come out sorted)', () => {
    const store = open();
    store.addFill(fill('a', 2));
    const real = DatabaseSync.prototype.prepare;
    const sqls: string[] = [];
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      sqls.push(sql);
      return real.call(this, sql);
    });
    expect(store.fillSubaccounts()).toEqual([0, 2]);
    vi.restoreAllMocks();
    expect(sqls.find((s) => s.includes('fill_conflicts'))).toMatch(/ ORDER BY s$/);
  });

  it('includes a subaccount named only by an extra copy that adds it', () => {
    const store = open();
    store.addFill(fill('a'));
    expect(store.addFill(fill('a', 3))).toBe('extra');
    expect(store.fillSubaccounts()).toEqual([0, 3]);
  });

  it('includes a subaccount named only by a conflicting copy that differs in it', () => {
    const store = open();
    store.addFill(fill('b', 1));
    expect(store.addFill(fill('b', 3))).toBe('conflict');
    expect(store.fillSubaccounts()).toEqual([0, 1, 3]);
  });
});

describe('fillsSince', () => {
  function fillAt(tradeId: string, tsMs: number, subaccount?: number): LedgerFillInput {
    const f = fill(tradeId, subaccount);
    f.fill.tsMs = tsMs;
    return f;
  }

  it('is empty with no fills, and when every fill is earlier', () => {
    const store = open();
    expect(store.fillsSince(0)).toEqual([]);
    store.addFill(fillAt('a', 1000));
    expect(store.fillsSince(1001)).toEqual([]);
  });

  it('includes a fill at exactly fromMs and leaves an earlier one out', () => {
    const store = open();
    store.addFill(fillAt('a', 999));
    store.addFill(fillAt('b', 1000));
    store.addFill(fillAt('c', 1001));
    expect(store.fillsSince(1000).map((f) => f.tradeId)).toEqual(['b', 'c']);
  });

  it('is oldest first, then by trade ID, in brief', () => {
    const store = open();
    store.addFill(fillAt('z', 500, 4));
    store.addFill(fillAt('b', 700));
    store.addFill(fillAt('a', 700));
    store.addFill(fillAt('m', 100));
    expect(store.fillsSince(0)).toEqual([
      { tradeId: 'm', ticker: 'KXTEST-1', subaccount: 0, tsMs: 100 },
      { tradeId: 'z', ticker: 'KXTEST-1', subaccount: 4, tsMs: 500 },
      { tradeId: 'a', ticker: 'KXTEST-1', subaccount: 0, tsMs: 700 },
      { tradeId: 'b', ticker: 'KXTEST-1', subaccount: 0, tsMs: 700 },
    ]);
  });

  it('reads a NULL subaccount as 0 and keeps a named one', () => {
    const store = open();
    store.addFill(fillAt('a', 10));
    store.addFill(fillAt('b', 20, 0));
    store.addFill(fillAt('c', 30, 7));
    expect(store.fillsSince(0).map((f) => f.subaccount)).toEqual([0, 0, 7]);
  });

  it('reports the subaccount a kept extra copy adds when the fill names none, the earliest such', () => {
    const store = open();
    store.addFill(fillAt('a', 10));
    expect(store.addFill(fillAt('a', 10, 3))).toBe('extra');
    expect(store.addFill(fillAt('a', 10, 5))).toBe('extra'); // a later extra adds 5 too: the earliest (3) is reported
    expect(store.fillsSince(0).map((f) => f.subaccount)).toEqual([3]);
  });

  it('keeps a fill\'s own subaccount when a conflicting copy names another', () => {
    const store = open();
    store.addFill(fillAt('b', 10, 1));
    expect(store.addFill(fillAt('b', 10, 3))).toBe('conflict');
    expect(store.fillsSince(0).map((f) => f.subaccount)).toEqual([1]);
  });

  it("does not take the subaccount of a conflicting copy that adds one but also differs", () => {
    const store = open();
    store.addFill(fillAt('a', 10));
    const copy = fillAt('a', 10, 3);
    copy.fill.yesPrice = 4000;
    expect(store.addFill(copy)).toBe('conflict');
    expect(store.fillsSince(0).map((f) => f.subaccount)).toEqual([0]);
  });

  it('takes the extra copy of the same trade only: a fill of another trade stays 0', () => {
    const store = open();
    store.addFill(fillAt('a', 10));
    store.addFill(fillAt('b', 20));
    expect(store.addFill(fillAt('b', 20, 3))).toBe('extra');
    expect(store.fillsSince(0).map((f) => [f.tradeId, f.subaccount])).toEqual([
      ['a', 0],
      ['b', 3],
    ]);
  });

  it.each([[Number.NaN], [1.5], [Infinity], [2 ** 53], ['5'], [undefined], [null]])('refuses %s', (bad) => {
    const store = open();
    expect(() => store.fillsSince(bad as unknown as number)).toThrow('a request could not be read');
  });
});

describe('earliestHeldMs', () => {
  const KEY = '3f2b8c1e-9d4a-4e7b-8a61-5c0d2e9f7a13';
  function fillAt(tradeId: string, tsMs: number, subaccount?: number): LedgerFillInput {
    const f = fill(tradeId, subaccount);
    f.fill.tsMs = tsMs;
    return f;
  }
  function commitAt(store: LedgerStore, atMs: number): void {
    store.commitOrder({
      orderKey: KEY, source: 'improvedbroccoli', subaccount: 0, ticker: 'KXTEST-1', eventTicker: 'KXTEST', bookSide: 'bid', yesPrice: 5000, count: 100,
      immediateClose: false, maxCost: 500_000, maxFee: 17_500, localDate: '2026-11-18', atMs,
    });
  }

  it('is undefined on an empty ledger', () => {
    expect(open().earliestHeldMs()).toBeUndefined();
  });

  it('is the earliest fill time with fills only', () => {
    const store = open();
    store.addFill(fillAt('a', 5000));
    store.addFill(fillAt('b', 3000));
    store.addFill(fillAt('c', 4000));
    expect(store.earliestHeldMs()).toBe(3000);
  });

  it('is the earliest order event time with order events only (any step counts)', () => {
    const store = open();
    commitAt(store, Date.UTC(2026, 10, 18, 12, 0, 3));
    store.addOrderStep({ orderKey: KEY, kind: 'accepted', atMs: Date.UTC(2026, 10, 18, 12, 0, 4), orderId: 'K-1' });
    expect(store.earliestHeldMs()).toBe(Date.UTC(2026, 10, 18, 12, 0, 3));
  });

  it('is the earlier of the two when both are held, the fill earlier or the order earlier', () => {
    const early = open();
    early.addFill(fillAt('a', Date.UTC(2026, 10, 18, 11, 0, 0)));
    commitAt(early, Date.UTC(2026, 10, 18, 12, 0, 3));
    expect(early.earliestHeldMs()).toBe(Date.UTC(2026, 10, 18, 11, 0, 0));
    early.close();
    opened.splice(0);

    const late = LedgerStore.open(tmp.file('sub', 'ledger2.db'), 'production');
    opened.push(late);
    late.addFill(fillAt('a', Date.UTC(2026, 10, 18, 13, 0, 0)));
    commitAt(late, Date.UTC(2026, 10, 18, 12, 0, 3));
    expect(late.earliestHeldMs()).toBe(Date.UTC(2026, 10, 18, 12, 0, 3));
  });

  it('does not count a conflicting copy of a fill that is earlier than the kept fill', () => {
    const store = open();
    store.addFill(fillAt('a', 5000));
    const copy = fillAt('a', 1000);
    expect(store.addFill(copy)).toBe('conflict');
    expect(store.earliestHeldMs()).toBe(5000);
  });

  it('does not count an audit row, and reads without changing anything', () => {
    const store = open();
    store.addAudit({ atMs: 1, source: 'main', kind: 'lock', outcome: 'locked' });
    expect(store.earliestHeldMs()).toBeUndefined();
    store.addFill(fillAt('a', 5000));
    expect(store.earliestHeldMs()).toBe(5000);
    expect(store.earliestHeldMs()).toBe(5000);
    expect(store.fillCount()).toBe(1);
  });

  it('counts an order whose only rows are later steps (any step counts, the commit is not needed)', () => {
    const store = open();
    const db = rawDb();
    try {
      const put = db.prepare("INSERT INTO order_events (order_key, environment, kind, at_ms) VALUES (?, 'production', ?, ?)");
      put.run(KEY, 'accepted', 2000);
      put.run(KEY, 'canceled', 3000);
    } finally {
      db.close();
    }
    expect(store.earliestHeldMs()).toBe(2000);
    store.addFill(fillAt('a', 5000));
    expect(store.earliestHeldMs()).toBe(2000);
    store.addFill(fillAt('b', 1500));
    expect(store.earliestHeldMs()).toBe(1500);
  });

  it('does not count a record, however early its time or its receipt', () => {
    const store = open();
    expect(store.addRecord(rec({ kind: 'settlement', key: 'st-1', recordTimeMs: 100, receivedAtMs: 50, raw: '{"id":"st-1"}' }))).toBe('added');
    expect(store.earliestHeldMs()).toBeUndefined();
    store.addFill(fillAt('a', 5000));
    expect(store.earliestHeldMs()).toBe(5000);
    commitAt(store, Date.UTC(2026, 10, 18, 12, 0, 3));
    expect(store.earliestHeldMs()).toBe(5000);
  });
});

describe('fillMarkMs and setFillMarkMs (step 10a)', () => {
  const metaRows = (): unknown[] => {
    const db = rawDb();
    try {
      return db.prepare('SELECT key, value FROM meta ORDER BY key').all();
    } finally {
      db.close();
    }
  };
  /** Writes the mark's `meta` row as it is given (a stored value the store would never write itself). */
  function putStored(value: string | null): void {
    const db = rawDb();
    try {
      db.prepare("INSERT INTO meta (key, value) VALUES ('fill_catchup_mark_ms', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(value);
    } finally {
      db.close();
    }
  }
  const BASE = [
    { key: 'environment', value: 'production' },
    { key: 'schema_version', value: '5' },
  ];

  it('is undefined when nothing was set, and the file holds no such key', () => {
    const store = open();
    expect(store.fillMarkMs()).toBeUndefined();
    expect(metaRows()).toEqual(BASE);
  });

  it('keeps what is set, over a reopen', () => {
    const store = open();
    store.setFillMarkMs(1_800_000_000_123);
    expect(store.fillMarkMs()).toBe(1_800_000_000_123);
    store.close();
    opened.splice(0);
    expect(open().fillMarkMs()).toBe(1_800_000_000_123);
  });

  it('replaces the value of its key only, backwards too (the store keeps what it is told), and adds one row at most', () => {
    const store = open();
    store.setFillMarkMs(2000);
    store.setFillMarkMs(3000);
    expect(store.fillMarkMs()).toBe(3000);
    store.setFillMarkMs(1000);
    expect(store.fillMarkMs()).toBe(1000);
    expect(metaRows()).toEqual([{ key: 'environment', value: 'production' }, { key: 'fill_catchup_mark_ms', value: '1000' }, { key: 'schema_version', value: '5' }]);
  });

  it('takes 1 and the largest safe whole number', () => {
    const store = open();
    store.setFillMarkMs(1);
    expect(store.fillMarkMs()).toBe(1);
    store.setFillMarkMs(Number.MAX_SAFE_INTEGER);
    expect(store.fillMarkMs()).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([['12.5'], ['-5'], ['0'], ['abc'], [''], ['1e3'], ['0x10'], [' 5'], ['5 '], ['007'], ['+5'], ['9007199254740993'], ['99999999999999999999'], [null]])(
    'reads a stored value of %j as undefined',
    (stored) => {
      const store = open();
      putStored(stored);
      expect(store.fillMarkMs()).toBeUndefined();
    },
  );

  it.each([[0], [-1], [1.5], [Number.NaN], [Infinity], [-Infinity], [2 ** 53], ['5'], [undefined], [null], [5n]])(
    'refuses %s with "a request could not be read" and writes nothing',
    (bad) => {
      const store = open();
      expect(() => store.setFillMarkMs(bad as unknown as number)).toThrow('a request could not be read');
      expect(store.fillMarkMs()).toBeUndefined();
      expect(metaRows()).toEqual(BASE);
      store.setFillMarkMs(4000);
      expect(() => store.setFillMarkMs(bad as unknown as number)).toThrow('a request could not be read');
      expect(store.fillMarkMs()).toBe(4000);
    },
  );

  it('leaves the environment and schema_version rows, the tables and the owner\'s rows as they were', () => {
    const store = open();
    store.addFill(fill('a'));
    store.addRecord(rec());
    const tablesBefore = (() => {
      const db = rawDb();
      try {
        return [names(db, 'table'), names(db, 'trigger'), names(db, 'index')];
      } finally {
        db.close();
      }
    })();
    store.setFillMarkMs(5000);
    store.setFillMarkMs(6000);
    expect(metaRows()).toEqual([{ key: 'environment', value: 'production' }, { key: 'fill_catchup_mark_ms', value: '6000' }, { key: 'schema_version', value: '5' }]);
    const db = rawDb();
    try {
      expect([names(db, 'table'), names(db, 'trigger'), names(db, 'index')]).toEqual(tablesBefore);
    } finally {
      db.close();
    }
    expect([store.fillCount(), store.conflictCount(), store.recordCount(), store.auditCount(), store.schemaVersion()]).toEqual([1, 0, 1, 0, 5]);
  });

  it('with the key present, the file still opens as production, as before', () => {
    const store = open();
    store.setFillMarkMs(5000);
    store.close();
    opened.splice(0);
    expect(open('production').fillMarkMs()).toBe(5000);
  });
});

describe('the new record kinds', () => {
  it.each(['subaccount-transfer', 'internal-transfer'] as const)('addRecord takes %s', (kind) => {
    const store = open();
    expect(store.addRecord(rec({ kind, key: 'transfer-1', raw: '{"transfer_id":"transfer-1"}' }))).toBe('added');
    expect(store.recordCount(kind)).toBe(1);
    expect(store.getRecordVersions(kind, 'transfer-1')).toHaveLength(1);
  });
});

describe('latestRecordTimeMs and recordCount', () => {
  it('latestRecordTimeMs is undefined when nothing has a time', () => {
    const store = open();
    expect(store.latestRecordTimeMs('settlement')).toBeUndefined();
    store.addRecord(rec({ kind: 'settlement', key: 'no-time' }));
    expect(store.latestRecordTimeMs('settlement')).toBeUndefined();
    expect(store.latestRecordTimeMs('settlement', 0)).toBeUndefined();
  });

  it('is the maximum for a kind, with or without a subaccount', () => {
    const store = open();
    store.addRecord(rec({ kind: 'settlement', key: '0|A|1', subaccount: 0, recordTimeMs: 100 }));
    store.addRecord(rec({ kind: 'settlement', key: '0|B|2', subaccount: 0, recordTimeMs: 300, raw: '{"b":1}' }));
    store.addRecord(rec({ kind: 'settlement', key: '2|A|3', subaccount: 2, recordTimeMs: 200, raw: '{"c":1}' }));
    store.addRecord(rec({ kind: 'settlement', key: '2|A|4', subaccount: 2, recordTimeMs: 900, raw: '{"d":1}' }));
    store.addRecord(rec({ kind: 'deposit', key: 'd', recordTimeMs: 5000 }));
    expect(store.latestRecordTimeMs('settlement')).toBe(900);
    expect(store.latestRecordTimeMs('settlement', 0)).toBe(300);
    expect(store.latestRecordTimeMs('settlement', 2)).toBe(900);
    expect(store.latestRecordTimeMs('settlement', 7)).toBeUndefined();
    expect(store.latestRecordTimeMs('deposit')).toBe(5000);
    expect(store.latestRecordTimeMs('credit')).toBeUndefined();
  });

  it('takes the kind and the subaccount together: another kind in the same subaccount does not count', () => {
    const store = open();
    store.addRecord(rec({ kind: 'settlement', key: 's', subaccount: 2, recordTimeMs: 100 }));
    store.addRecord(rec({ kind: 'deposit', key: 'd', subaccount: 2, recordTimeMs: 900 }));
    expect(store.latestRecordTimeMs('settlement', 2)).toBe(100);
    expect(store.latestRecordTimeMs('deposit', 2)).toBe(900);
    expect(store.latestRecordTimeMs('credit', 2)).toBeUndefined();
  });

  it('recordCount counts every version, by kind and in all', () => {
    const store = open();
    expect(store.recordCount()).toBe(0);
    store.addRecord(rec({ kind: 'deposit', key: 'a', raw: '{"v":1}' }));
    store.addRecord(rec({ kind: 'deposit', key: 'a', raw: '{"v":2}' }));
    store.addRecord(rec({ kind: 'deposit', key: 'b' }));
    store.addRecord(rec({ kind: 'credit', key: 'c' }));
    expect(store.recordCount('deposit')).toBe(3);
    expect(store.recordCount('credit')).toBe(1);
    expect(store.recordCount('withdrawal')).toBe(0);
    expect(store.recordCount()).toBe(4);
  });
});
