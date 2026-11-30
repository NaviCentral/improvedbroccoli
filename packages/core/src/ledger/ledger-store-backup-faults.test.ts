/**
 * The ledger store's daily backup when a step of it fails (step 6c; KaDesk's decision 21 point 4), and the migration's backup check: what real files
 * in a temp folder can't make happen. `node:fs` and `node:sqlite` are wrapped so that every call passes through to the real one, except the
 * one a test switches to fail (a flush, a rename, a listing, a delete, a final name that "exists") or, for the read-only open the backup
 * check makes, a wrong `quick_check` or a count off by one. The store's own connection stays real. Synthetic data only.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { LedgerStore } from './ledger-store';
import type { LedgerFillInput, LedgerRecordInput, OrderCommitInput } from './types';

const ctl = vi.hoisted(() => {
  const fresh = () => ({
    fsyncFails: false,
    renameFails: false,
    existsTrueFor: undefined as string | undefined,
    readdirFails: undefined as { folder: string; call: number } | undefined,
    readdirCalls: 0,
    unlinkFails: undefined as { file: string; times: number } | undefined,
    unlinkCalls: [] as string[],
    quickCheck: undefined as string | undefined,
    countOffBy: {} as Record<string, number>,
    /** A path the read-only open fails for (an older backup that can't be opened). */
    openFailsFor: undefined as string | undefined,
    fsyncedFds: [] as number[],
    partialFds: [] as number[],
    closedFds: [] as number[],
    /** The `.partial` descriptors opened and not yet closed (descriptor numbers are reused, so a list of closes can't tell). */
    openPartial: new Set<number>(),
    /** The descriptors opened on a migration backup (a name with `-before-`), with the flags each was opened with, and which are still open. */
    migrationOpens: [] as { fd: number; flags: unknown }[],
    openMigration: new Set<number>(),
    /** What the migration backup's steps did, in order: 'flush' (an fsync on a migration backup's descriptor) and 'check' (the read-only open of the check). */
    events: [] as string[],
  });
  const same = (a: unknown, b: string): boolean => typeof a === 'string' && a.replace(/\\/g, '/') === b.replace(/\\/g, '/');
  return { s: fresh(), fresh, same };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      if (String(args[0]).endsWith('.partial')) {
        ctl.s.partialFds.push(fd);
        ctl.s.openPartial.add(fd);
      }
      if (/-before-v\d+-/.test(String(args[0]))) {
        ctl.s.migrationOpens.push({ fd, flags: args[1] });
        ctl.s.openMigration.add(fd);
      }
      return fd;
    }) as typeof actual.openSync,
    closeSync: ((fd: number) => {
      ctl.s.closedFds.push(fd);
      ctl.s.openPartial.delete(fd);
      ctl.s.openMigration.delete(fd);
      return actual.closeSync(fd);
    }) as typeof actual.closeSync,
    fsyncSync: ((fd: number) => {
      ctl.s.fsyncedFds.push(fd);
      if (ctl.s.openMigration.has(fd)) ctl.s.events.push('flush');
      if (ctl.s.fsyncFails) throw new Error('EIO: the flush failed');
      return actual.fsyncSync(fd);
    }) as typeof actual.fsyncSync,
    renameSync: ((...args: Parameters<typeof actual.renameSync>) => {
      if (ctl.s.renameFails) throw new Error('EIO: the rename failed');
      return actual.renameSync(...args);
    }) as typeof actual.renameSync,
    existsSync: ((p: unknown) => {
      if (ctl.s.existsTrueFor !== undefined && ctl.same(p, ctl.s.existsTrueFor)) return true;
      return (actual.existsSync as (q: unknown) => boolean)(p);
    }) as typeof actual.existsSync,
    readdirSync: ((...args: unknown[]) => {
      const f = ctl.s.readdirFails;
      if (f !== undefined && ctl.same(args[0], f.folder)) {
        ctl.s.readdirCalls += 1;
        if (ctl.s.readdirCalls === f.call) throw new Error('EIO: the folder could not be listed');
      }
      return (actual.readdirSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readdirSync,
    unlinkSync: ((p: unknown) => {
      ctl.s.unlinkCalls.push(String(p));
      const f = ctl.s.unlinkFails;
      if (f !== undefined && ctl.same(p, f.file) && f.times > 0) {
        f.times -= 1;
        throw new Error('EPERM: the file could not be deleted');
      }
      return (actual.unlinkSync as (q: unknown) => void)(p);
    }) as typeof actual.unlinkSync,
  };
});

vi.mock('node:sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:sqlite')>();
  class DatabaseSync extends actual.DatabaseSync {
    readonly isCopyCheck: boolean;
    constructor(...args: ConstructorParameters<typeof actual.DatabaseSync>) {
      if ((args[1] as { readOnly?: boolean } | undefined)?.readOnly === true && ctl.s.openFailsFor !== undefined && ctl.same(args[0], ctl.s.openFailsFor)) {
        throw new Error('the file could not be opened');
      }
      super(...args);
      this.isCopyCheck = (args[1] as { readOnly?: boolean } | undefined)?.readOnly === true;
      if (this.isCopyCheck && /-before-v\d+-/.test(String(args[0]))) ctl.s.events.push('check');
    }
    override prepare(sql: string): ReturnType<InstanceType<typeof actual.DatabaseSync>['prepare']> {
      const statement = super.prepare(sql);
      if (!this.isCopyCheck) return statement;
      if (ctl.s.quickCheck !== undefined && sql === 'PRAGMA quick_check') {
        return { all: () => [{ quick_check: ctl.s.quickCheck }] } as unknown as typeof statement;
      }
      const m = /^SELECT COUNT\(\*\) AS n FROM (\w+)$/.exec(sql);
      const off = m === null ? undefined : ctl.s.countOffBy[m[1]!];
      if (off !== undefined && off !== 0) {
        return { get: () => ({ n: Number((statement.get() as { n: number | bigint }).n) + off }) } as unknown as typeof statement;
      }
      return statement;
    }
  }
  return { ...actual, DatabaseSync };
});

const tmp = useTempDir('improvedbroccoli-ledger-faults-');
const opened: LedgerStore[] = [];

const DAY = 86_400_000;
const FAILED = 'the ledger file could not be backed up';
const MIGRATION_FAILED = 'the ledger file could not be backed up before its update';
const NOW = Date.UTC(2026, 10, 18, 9, 5, 7, 123);

beforeEach(() => {
  ctl.s = ctl.fresh();
});

afterEach(() => {
  ctl.s = ctl.fresh();
  for (const s of opened.splice(0)) s.close();
});

function open(): LedgerStore {
  const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
  opened.push(store);
  return store;
}

function fill(tradeId: string, over: Partial<LedgerFillInput['fill']> = {}): LedgerFillInput {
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
      ...over,
    },
    raw: '{"type":"fill"}',
  };
}

function rec(over: Partial<LedgerRecordInput> = {}): LedgerRecordInput {
  return { kind: 'deposit', key: 'dep-1', receivedAtMs: 1_800_000_001_000, raw: '{"id":"dep-1","status":"pending"}', ...over };
}

/** The order's time: on its date, 2026-11-18 (a commit's date must be within a day of its time's UTC date). */
const ORDER_AT = Date.UTC(2026, 10, 18, 12, 0, 3);

/** A committed order (a lower-case UUID key, as improvedbroccoli makes them). */
function order(over: Partial<OrderCommitInput> = {}): OrderCommitInput {
  return {
    orderKey: '3f2b8c1e-9d4a-4e7b-8a61-5c0d2e9f7a13',
    source: 'improvedbroccoli',
    subaccount: 0,
    ticker: 'KXTEST-1',
    eventTicker: 'KXTEST',
    bookSide: 'bid',
    yesPrice: 5000,
    count: 100,
    immediateClose: false,
    maxCost: 500_000,
    maxFee: 17_500,
    localDate: '2026-11-18',
    atMs: ORDER_AT,
    ...over,
  };
}

/** A store holding fills, a conflict, an extra, records and a committed order. */
function fullStore(): LedgerStore {
  const store = open();
  expect(store.commitOrder(order())).toBe('committed');
  expect(store.addFill(fill('t-1'))).toBe('added');
  expect(store.addFill(fill('t-2'))).toBe('added');
  expect(store.addFill(fill('t-1', { yesPrice: 5100 }))).toBe('conflict');
  expect(store.addFill(fill('t-2', { subaccount: 3 }))).toBe('extra');
  expect(store.addRecord(rec())).toBe('added');
  expect(store.addRecord(rec({ kind: 'withdrawal', key: 'wd-1', raw: '{"id":"wd-1"}' }))).toBe('added');
  return store;
}

const BACKUPS = (): string => tmp.file('sub', 'ledger-backups');

function stampOf(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function dailyName(ms: number): string {
  return `ledger-daily-${stampOf(ms)}.db`;
}

function listing(): string[] {
  return readdirSync(BACKUPS()).sort();
}

function put(name: string, content = ''): void {
  mkdirSync(BACKUPS(), { recursive: true });
  writeFileSync(`${BACKUPS()}/${name}`, content);
}

/**
 * A real-layout daily backup: a ledger file made on a separate temp file by `build` (a store with the wanted rows; none for an empty ledger),
 * closed, and copied into the backups folder under `name` the way the daily backup copies (`VACUUM INTO`, which leaves no write-ahead log
 * beside the file for a read-only open to make).
 */
let sourceCount = 0;
function putLedger(name: string, build?: (store: LedgerStore) => void): void {
  sourceCount += 1;
  const source = tmp.file('source', `ledger-${sourceCount}.db`);
  const store = LedgerStore.open(source, 'production');
  try {
    build?.(store);
  } finally {
    store.close();
  }
  mkdirSync(BACKUPS(), { recursive: true });
  const raw = new DatabaseSync(source);
  try {
    raw.prepare('VACUUM INTO ?').run(`${BACKUPS()}/${name}`);
  } finally {
    raw.close();
  }
}

/** Switches every fault off, so the test's own reads and a later call are real. */
function disarm(): void {
  const s = ctl.s;
  s.fsyncFails = false;
  s.renameFails = false;
  s.existsTrueFor = undefined;
  s.readdirFails = undefined;
  s.unlinkFails = undefined;
  s.quickCheck = undefined;
  s.countOffBy = {};
  s.openFailsFor = undefined;
}

/** The call is refused with the fixed phrase; no `.partial` and no final file is left; the ledger is unchanged and works; and a call without the fault makes the backup. */
function expectRefusedAndWorking(store: LedgerStore, inspect?: () => void): void {
  const fills = store.fillCount();
  const conflicts = store.conflictCount();
  const records = store.recordCount();
  expect(() => store.backUpDaily(NOW)).toThrow(new Error(FAILED));
  inspect?.();
  disarm();
  expect(listing()).toEqual([]);
  expect(existsSync(`${BACKUPS()}/${dailyName(NOW)}`)).toBe(false);
  expect([store.fillCount(), store.conflictCount(), store.recordCount()]).toEqual([fills, conflicts, records]);
  expect(store.quickCheck()).toBe(true);
  expect(store.addFill(fill('t-after'))).toBe('added');
  expect(store.addRecord(rec({ kind: 'credit', key: 'cr-1', raw: '{"id":"cr-1"}' }))).toBe('added');
  expect(store.backUpDaily(NOW)).toBe('made');
  expect(listing()).toEqual([dailyName(NOW)]);
}

describe('the backup is made with a flush (a real run, as the baseline of the faults below)', () => {
  it('flushes the descriptor it opened for the copy, and closes every descriptor it opened', () => {
    const store = fullStore();
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(ctl.s.partialFds).toHaveLength(2); // the exclusive create, and the read-write open for the flush
    expect(ctl.s.fsyncedFds).toEqual([ctl.s.partialFds[1]]);
    for (const fd of ctl.s.partialFds) expect(ctl.s.closedFds).toContain(fd);
    expect(ctl.s.openPartial.size).toBe(0);
  });
});

describe('a step of the copy fails', () => {
  it('a flush that fails: the fixed phrase, no .partial, no final file, the ledger working, and the descriptor closed', () => {
    const store = fullStore();
    ctl.s.fsyncFails = true;
    expectRefusedAndWorking(store, () => {
      expect(ctl.s.fsyncedFds).toHaveLength(1);
      for (const fd of ctl.s.partialFds) expect(ctl.s.closedFds).toContain(fd);
      expect(ctl.s.openPartial.size).toBe(0);
    });
  });

  it('a rename that fails: the fixed phrase, no .partial, no final file, the ledger working', () => {
    const store = fullStore();
    ctl.s.renameFails = true;
    expectRefusedAndWorking(store);
  });

  it('a final name that exists (existsSync says so): the fixed phrase, no .partial, no new final file, the ledger working', () => {
    const store = fullStore();
    ctl.s.existsTrueFor = `${BACKUPS()}/${dailyName(NOW)}`;
    expectRefusedAndWorking(store);
  });
});

describe('a copy that fails its check is refused', () => {
  it.each([
    ['its quick_check is not ok', { quickCheck: 'row 1 missing from index x' }],
    ['it holds one fill more', { countOffBy: { fills: 1 } }],
    ['it holds one fill fewer', { countOffBy: { fills: -1 } }],
    ['it holds one kept copy more', { countOffBy: { fill_conflicts: 1 } }],
    ['it holds one kept copy fewer', { countOffBy: { fill_conflicts: -1 } }],
    ['it holds one record more', { countOffBy: { records: 1 } }],
    ['it holds one record fewer', { countOffBy: { records: -1 } }],
    ['it holds one order event more', { countOffBy: { order_events: 1 } }],
    ['it holds one order event fewer', { countOffBy: { order_events: -1 } }],
    ['it holds one audit row more', { countOffBy: { audit_log: 1 } }],
    ['it holds one audit row fewer', { countOffBy: { audit_log: -1 } }],
  ] as const)('%s', (_label, fault) => {
    const store = fullStore();
    if ('quickCheck' in fault) ctl.s.quickCheck = fault.quickCheck;
    else ctl.s.countOffBy = { ...fault.countOffBy };
    expectRefusedAndWorking(store);
  });
});

describe('the migration backup check', () => {
  /**
   * A version 1 file holding two fills and a kept copy, made by taking a new file back two versions (`records` and `order_events` are
   * dropped, and their triggers and indexes with them); or, `version` 2, a version 2 file also holding two records (`order_events`
   * dropped); or, `version` 3, a version 3 file also holding two records and one order (version 4 adds no table, so only its number goes back).
   * `audit_log` (version 5) is dropped from every one of them.
   */
  function makeV1(version: 1 | 2 | 3 = 1): void {
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    store.addFill(fill('t-1'));
    store.addFill(fill('t-2'));
    store.addFill(fill('t-1', { yesPrice: 5100 }));
    if (version >= 2) {
      store.addRecord(rec());
      store.addRecord(rec({ kind: 'withdrawal', key: 'wd-1', raw: '{"id":"wd-1"}' }));
    }
    store.close();
    const db = new DatabaseSync(tmp.file('sub', 'ledger.db'));
    for (const t of ['audit_log_no_update', 'audit_log_no_delete', 'audit_log_no_replace_id']) db.exec(`DROP TRIGGER ${t}`);
    db.exec('DROP TABLE audit_log'); // its index goes with it
    if (version < 3) db.exec('DROP TABLE order_events');
    else db.exec("INSERT INTO order_events (order_key, environment, kind, at_ms) VALUES ('k', 'production', 'committed', 1)");
    if (version === 1) {
      for (const t of ['records_no_update', 'records_no_delete', 'records_no_replace_id', 'records_once']) db.exec(`DROP TRIGGER ${t}`);
      db.exec('DROP TABLE records');
    }
    db.exec(`UPDATE meta SET value = '${version}' WHERE key = 'schema_version'`);
    db.close();
  }

  function version(): string {
    const db = new DatabaseSync(tmp.file('sub', 'ledger.db'));
    try {
      return (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value;
    } finally {
      db.close();
    }
  }

  it('flushes the backup to disk before checking it: an fsync on the descriptor opened read-write on the backup, closed afterwards', () => {
    makeV1();
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    opened.push(store);
    expect(version()).toBe('5');
    // the exclusive create ('wx', closed at once), then the read-write open the flush uses
    expect(ctl.s.migrationOpens.map((o) => o.flags)).toEqual(['wx', 'r+']);
    const flushed = ctl.s.migrationOpens[1]!.fd;
    expect(ctl.s.fsyncedFds.filter((fd) => fd === flushed)).toHaveLength(1);
    expect(ctl.s.fsyncedFds).toEqual([flushed]);
    expect(ctl.s.openMigration.size).toBe(0);
    for (const { fd } of ctl.s.migrationOpens) expect(ctl.s.closedFds).toContain(fd);
    expect(ctl.s.events).toEqual(['flush', 'check']);
  });

  it.each([[1], [2], [3]] as const)(
    'a flush that fails from version %i: the open is refused with the fixed phrase, no backup is left, the descriptor is closed, the check is not reached, and the file stays at its old version',
    (from) => {
      makeV1(from);
      ctl.s.fsyncFails = true;
      expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow(new Error(MIGRATION_FAILED));
      expect(ctl.s.fsyncedFds).toHaveLength(1);
      expect(ctl.s.events).toEqual(['flush']);
      expect(ctl.s.openMigration.size).toBe(0);
      for (const { fd } of ctl.s.migrationOpens) expect(ctl.s.closedFds).toContain(fd);
      disarm();
      expect(readdirSync(BACKUPS())).toEqual([]);
      expect(version()).toBe(String(from));
      // without the fault the same file migrates, and the backup is kept
      const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
      opened.push(store);
      expect(version()).toBe('5');
      expect(readdirSync(BACKUPS())).toHaveLength(1);
      expect(readdirSync(BACKUPS())[0]).toMatch(new RegExp(`^ledger-v${from}-before-v5-\\d{8}T\\d{6}Z\\.db$`));
    },
  );

  it.each([
    ['one kept copy more', { countOffBy: { fill_conflicts: 1 } }],
    ['one kept copy fewer', { countOffBy: { fill_conflicts: -1 } }],
    ['one fill more', { countOffBy: { fills: 1 } }],
    ['a quick_check that is not ok', { quickCheck: 'row 1 missing from index x' }],
  ] as const)('refuses the open when the backup holds %s, leaves no backup, and keeps the file at version 1', (_label, fault) => {
    makeV1();
    if ('quickCheck' in fault) ctl.s.quickCheck = fault.quickCheck;
    else ctl.s.countOffBy = { ...fault.countOffBy };
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow(new Error(MIGRATION_FAILED));
    disarm();
    expect(readdirSync(BACKUPS())).toEqual([]);
    expect(version()).toBe('1');
    // without the fault the same file migrates, and the backup is kept
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    opened.push(store);
    expect(version()).toBe('5');
    expect(readdirSync(BACKUPS())).toHaveLength(1);
    expect(readdirSync(BACKUPS())[0]).toMatch(/^ledger-v1-before-v5-\d{8}T\d{6}Z\.db$/);
  });

  it.each([
    ['one record more', { countOffBy: { records: 1 } }],
    ['one record fewer', { countOffBy: { records: -1 } }],
    ['one fill fewer', { countOffBy: { fills: -1 } }],
    ['a quick_check that is not ok', { quickCheck: 'row 1 missing from index x' }],
  ] as const)('from version 2, refuses the open when the backup holds %s, leaves no backup, and keeps the file at version 2', (_label, fault) => {
    makeV1(2);
    if ('quickCheck' in fault) ctl.s.quickCheck = fault.quickCheck;
    else ctl.s.countOffBy = { ...fault.countOffBy };
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow(new Error(MIGRATION_FAILED));
    disarm();
    expect(readdirSync(BACKUPS())).toEqual([]);
    expect(version()).toBe('2');
    // without the fault the same file migrates, and the backup is kept under the new name
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    opened.push(store);
    expect(version()).toBe('5');
    expect(store.recordCount()).toBe(2);
    expect(readdirSync(BACKUPS())).toHaveLength(1);
    expect(readdirSync(BACKUPS())[0]).toMatch(/^ledger-v2-before-v5-\d{8}T\d{6}Z\.db$/);
  });

  it.each([
    ['one record more', { countOffBy: { records: 1 } }],
    ['one record fewer', { countOffBy: { records: -1 } }],
    ['one fill fewer', { countOffBy: { fills: -1 } }],
    ['one kept copy more', { countOffBy: { fill_conflicts: 1 } }],
    ['one order more', { countOffBy: { order_events: 1 } }],
    ['one order fewer', { countOffBy: { order_events: -1 } }],
    ['a quick_check that is not ok', { quickCheck: 'row 1 missing from index x' }],
  ] as const)('from version 3, refuses the open when the backup holds %s, leaves no backup, and keeps the file at version 3', (_label, fault) => {
    makeV1(3);
    if ('quickCheck' in fault) ctl.s.quickCheck = fault.quickCheck;
    else ctl.s.countOffBy = { ...fault.countOffBy };
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow(new Error(MIGRATION_FAILED));
    disarm();
    expect(readdirSync(BACKUPS())).toEqual([]);
    expect(version()).toBe('3');
    // without the fault the same file is updated, and the backup is kept under the new name
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    opened.push(store);
    expect(version()).toBe('5');
    expect(store.recordCount()).toBe(2);
    expect(readdirSync(BACKUPS())).toHaveLength(1);
    expect(readdirSync(BACKUPS())[0]).toMatch(/^ledger-v3-before-v5-\d{8}T\d{6}Z\.db$/);
  });

  it.each([[1], [2], [3]] as const)('from version %i, a count that is off for audit_log is not checked (the file has no audit_log table to compare with)', (from) => {
    makeV1(from);
    ctl.s.countOffBy = { audit_log: 1 };
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    opened.push(store);
    disarm();
    expect(version()).toBe('5');
    expect(store.auditCount()).toBe(0);
    expect(readdirSync(BACKUPS())).toHaveLength(1);
  });

  it('from version 1, a count that is off for records is not checked (the file has no records table to compare with)', () => {
    makeV1();
    ctl.s.countOffBy = { records: 1 };
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    opened.push(store);
    disarm();
    expect(version()).toBe('5');
    expect(readdirSync(BACKUPS())).toHaveLength(1);
  });
});

describe('a .partial of the very name the call uses that the clean-up could not delete', () => {
  it('is not taken over: the call throws, the empty file is left as it was, and nothing is made', () => {
    const store = fullStore();
    const partialName = `${dailyName(NOW)}.partial`;
    put(partialName, '');
    ctl.s.unlinkFails = { file: `${BACKUPS()}/${partialName}`, times: 1 }; // the clean-up's delete fails; the failure path's would succeed
    expect(() => store.backUpDaily(NOW)).toThrow(new Error(FAILED));
    disarm();
    expect(ctl.s.unlinkCalls.filter((p) => p.endsWith(partialName))).toHaveLength(1); // the failure path did not try to delete a file it did not make
    expect(listing()).toEqual([partialName]);
    expect(readFileSync(`${BACKUPS()}/${partialName}`, 'utf8')).toBe('');
    expect(existsSync(`${BACKUPS()}/${dailyName(NOW)}`)).toBe(false);
    // the ledger is unaffected, and once the file is gone the backup is made
    expect(store.addFill(fill('t-after'))).toBe('added');
    expect(store.quickCheck()).toBe(true);
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([dailyName(NOW)]);
  });
});

describe('a folder whose listing fails', () => {
  it('in the due check (a real folder): throws the fixed phrase and makes nothing', () => {
    const store = fullStore();
    mkdirSync(BACKUPS(), { recursive: true });
    ctl.s.readdirFails = { folder: BACKUPS(), call: 1 };
    expect(() => store.backUpDaily(NOW)).toThrow(new Error(FAILED));
    disarm();
    expect(listing()).toEqual([]);
    expect(store.addFill(fill('t-after'))).toBe('added');
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([dailyName(NOW)]);
  });

  it('only in the prune (the second listing): the backup is still made, nothing is deleted though more than 3 daily backups are there, and the result is made-kept', () => {
    const store = fullStore();
    const older = [NOW - 6 * DAY, NOW - 5 * DAY, NOW - 4 * DAY, NOW - 3 * DAY].map(dailyName);
    for (const n of older) put(n); // empty files: empty databases, which the live file holds every row of, so a prune would delete the oldest two
    ctl.s.readdirFails = { folder: BACKUPS(), call: 2 };
    expect(store.backUpDaily(NOW)).toBe('made-kept');
    expect(ctl.s.readdirCalls).toBe(2); // the due check's, and the prune's: the folder is listed twice in all
    expect(ctl.s.unlinkCalls.filter((p) => p.endsWith('.db'))).toEqual([]);
    disarm();
    expect(listing()).toEqual([...older, dailyName(NOW)].sort());
    // the next day, the listing works: the prune deletes what it may, and nothing was lost
    expect(store.backUpDaily(NOW + DAY)).toBe('made');
    expect(listing()).toEqual([dailyName(NOW - 3 * DAY), dailyName(NOW), dailyName(NOW + DAY)].sort());
  });
});

describe('an older daily backup that cannot be opened', () => {
  it('beyond the newest 3 is kept, and the result is made-kept; once it can be opened it is deleted as held', () => {
    const store = fullStore();
    const older = [NOW - 5 * DAY, NOW - 4 * DAY, NOW - 3 * DAY].map(dailyName);
    for (const n of older) putLedger(n); // real, empty ledgers: the live file holds every row of each
    // the oldest's read-only open fails
    ctl.s.openFailsFor = `${BACKUPS()}/${older[0]!}`;
    expect(store.backUpDaily(NOW)).toBe('made-kept');
    disarm();
    expect(listing()).toEqual([...older, dailyName(NOW)].sort());
    expect(ctl.s.unlinkCalls.filter((p) => p.endsWith('.db'))).toEqual([]);
    // the same backup the next day, with the open working: nothing in it the live file lacks, so it goes
    expect(store.backUpDaily(NOW + DAY)).toBe('made');
    expect(listing()).toEqual([older[2]!, dailyName(NOW), dailyName(NOW + DAY)].sort());
  });

  it('within the newest 3 is opened too: it is kept, never deleted, and the result is made-kept', () => {
    const store = fullStore();
    const kept = dailyName(NOW - 3 * DAY);
    putLedger(kept);
    ctl.s.openFailsFor = `${BACKUPS()}/${kept}`;
    expect(store.backUpDaily(NOW)).toBe('made-kept');
    disarm();
    expect(listing()).toEqual([kept, dailyName(NOW)].sort());
    expect(ctl.s.unlinkCalls.filter((p) => p.endsWith('.db'))).toEqual([]);
    // the next day, the open works and the live file holds every row of it: still among the newest 3, so it stays
    expect(store.backUpDaily(NOW + DAY)).toBe('made');
    expect(listing()).toEqual([kept, dailyName(NOW), dailyName(NOW + DAY)].sort());
  });

  it('within the newest 3 and lacking a row the live file has not is kept, and the result is made-kept', () => {
    const store = fullStore();
    const kept = dailyName(NOW - 3 * DAY);
    putLedger(kept, (s) => {
      expect(s.addFill(fill('t-only-in-backup'))).toBe('added');
    });
    expect(store.backUpDaily(NOW)).toBe('made-kept');
    expect(listing()).toEqual([kept, dailyName(NOW)].sort());
    expect(ctl.s.unlinkCalls.filter((p) => p.endsWith('.db'))).toEqual([]);
  });
});

describe('a held backup beyond the newest 3 whose delete fails', () => {
  it('is left, the failure is ignored, and the result is made (nothing was kept for its rows); the next call deletes it', () => {
    const store = fullStore();
    const older = [NOW - 6 * DAY, NOW - 3 * DAY, NOW - 2 * DAY].map(dailyName);
    for (const n of older) put(n);
    ctl.s.unlinkFails = { file: `${BACKUPS()}/${older[0]!}`, times: 1 };
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(ctl.s.unlinkCalls.filter((p) => p.endsWith(older[0]!))).toHaveLength(1);
    expect(listing()).toEqual([...older, dailyName(NOW)].sort());
    disarm();
    expect(store.backUpDaily(NOW + DAY)).toBe('made');
    expect(listing()).toEqual([older[2]!, dailyName(NOW), dailyName(NOW + DAY)].sort());
  });
});

describe('two held backups beyond the newest 3, the newer one\'s delete failing', () => {
  it('leaves the newer, still deletes the older, and the result is made', () => {
    const store = fullStore();
    const [older, newer, ...within] = [NOW - 6 * DAY, NOW - 5 * DAY, NOW - 3 * DAY, NOW - 2 * DAY].map(dailyName);
    for (const n of [older!, newer!, ...within]) put(n);
    ctl.s.unlinkFails = { file: `${BACKUPS()}/${newer!}`, times: 1 };
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(ctl.s.unlinkCalls.filter((p) => p.endsWith(newer!))).toHaveLength(1);
    expect(ctl.s.unlinkCalls.filter((p) => p.endsWith(older!))).toHaveLength(1);
    expect(listing()).toEqual([newer!, ...within, dailyName(NOW)].sort());
  });
});

describe('a .partial the clean-up could not delete', () => {
  it('is not removed by the prune either, though 2 older daily backups are kept (it is not ranked with them)', () => {
    const store = fullStore();
    const stuck = 'ledger-daily-20261101T000000Z.db.partial';
    const older = [NOW - 3 * DAY, NOW - 2 * DAY].map(dailyName);
    put(stuck);
    for (const n of older) put(n);
    ctl.s.unlinkFails = { file: `${BACKUPS()}/${stuck}`, times: 1 }; // the clean-up's delete fails; a later one would work
    expect(store.backUpDaily(NOW)).toBe('made');
    disarm();
    expect(listing()).toEqual([stuck, ...older, dailyName(NOW)].sort());
  });
});

describe('names the .partial clean-up must not take', () => {
  it.each([
    'old-ledger-daily-20261101T000000Z.db.partial', // not at the start of the name
    'ledger-daily-2026111800T090507Z.db.partial', // 10 digits of date
    'ledger-daily-202611180T090507Z.db.partial', // 9 digits of date
    'ledger-daily-20261118T09050Z.db.partial', // 5 digits of time
    'ledger-daily-20261118T0905071Z.db.partial', // 7 digits of time
    'ledger-daily-20261118T090507Z.db.partial.old',
  ])('%s is never deleted', (name) => {
    const store = fullStore();
    put(name, 'not mine');
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([name, dailyName(NOW)].sort());
    expect(readFileSync(`${BACKUPS()}/${name}`, 'utf8')).toBe('not mine');
  });
});

describe('a time of 0', () => {
  it('is made, named ledger-daily-19700101T000000Z.db', () => {
    const store = fullStore();
    expect(store.backUpDaily(0)).toBe('made');
    expect(listing()).toEqual(['ledger-daily-19700101T000000Z.db']);
  });
});
