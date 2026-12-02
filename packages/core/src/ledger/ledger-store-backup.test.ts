/**
 * The ledger store's daily backup (step 6c; KaDesk's decision 21 point 4): `backUpDaily(nowMs)`, its due rule, the names it keeps and prunes,
 * its `.partial` file, and what it does when something is in the way. Real files in a temp folder; synthetic data only.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { HELD_CHECKS, LedgerStore } from './ledger-store';
import type { LedgerFillInput, LedgerRecordInput, OrderCommitInput } from './types';

const tmp = useTempDir('improvedbroccoli-ledger-daily-');
const opened: LedgerStore[] = [];

const DAY = 86_400_000;
const FAILED = 'the ledger file could not be backed up';
const NOW = Date.UTC(2026, 10, 18, 9, 5, 7, 123);

function open(): LedgerStore {
  const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
  opened.push(store);
  return store;
}

afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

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

/** A store holding fills, a conflict, an extra, and records of several kinds and versions: what `addFull` adds (a copy of `TEMPLATE.full`). */
function fullStore(): LedgerStore {
  return openCopyOf(TEMPLATE.full);
}

/** A store with no rows, on a copy of a ledger file `LedgerStore` made (`TEMPLATE.empty`). */
function emptyStore(): LedgerStore {
  return openCopyOf(TEMPLATE.empty);
}

/** Puts a copy of `template` where the live ledger file goes, and opens it. */
function openCopyOf(template: string): LedgerStore {
  mkdirSync(tmp.file('sub'), { recursive: true });
  copyFileSync(template, tmp.file('sub', 'ledger.db'));
  return open();
}

/** What `fullStore()` holds: 2 fills, 2 kept copies (a conflict and an extra) and 4 records, added to the store given. */
function addFull(store: LedgerStore): void {
  expect(store.addFill(fill('t-1'))).toBe('added');
  expect(store.addFill(fill('t-2'))).toBe('added');
  expect(store.addFill(fill('t-1', { yesPrice: 5100 }))).toBe('conflict');
  expect(store.addFill(fill('t-2', { subaccount: 3 }))).toBe('extra');
  expect(store.addRecord(rec())).toBe('added');
  expect(store.addRecord(rec({ raw: '{"id":"dep-1","status":"complete"}', receivedAtMs: 1_800_000_002_000 }))).toBe('changed');
  expect(store.addRecord(rec({ kind: 'withdrawal', key: 'wd-1', raw: '{"id":"wd-1"}' }))).toBe('added');
  expect(store.addRecord(rec({ kind: 'settlement', key: 'st-1', raw: '{"id":"st-1"}' }))).toBe('added');
}

/**
 * Ledger files made once for the whole file, then copied wherever a test needs one (the owner's decision 48, 108a: the suite's run
 * time). Every write of a store is flushed to disk (`synchronous = FULL`), and making the same files again in each test was most of
 * this file's time. Each is made by `LedgerStore` itself, from the same inputs a test used to make it from, so a copy holds exactly
 * what that test's own file held; `addFull`'s checks of what the store answers run once, here. None is ever opened by a test: only
 * copies are.
 *  - `empty`: a ledger with no rows, closed;
 *  - `full`: a ledger holding what `addFull` adds, closed;
 *  - `emptyBackup` and `heldBackup`: copies of those two in the rollback-journal mode, as {@link putBackup} leaves a backup.
 */
const TEMPLATE = { dir: '', empty: '', full: '', emptyBackup: '', heldBackup: '' };

beforeAll(() => {
  TEMPLATE.dir = mkdtempSync(path.join(tmpdir(), 'improvedbroccoli-ledger-daily-templates-'));
  TEMPLATE.empty = path.join(TEMPLATE.dir, 'empty.db');
  TEMPLATE.full = path.join(TEMPLATE.dir, 'full.db');
  TEMPLATE.emptyBackup = path.join(TEMPLATE.dir, 'empty-backup.db');
  TEMPLATE.heldBackup = path.join(TEMPLATE.dir, 'held-backup.db');
  LedgerStore.open(TEMPLATE.empty, 'production').close();
  const full = LedgerStore.open(TEMPLATE.full, 'production');
  try {
    addFull(full);
  } finally {
    full.close();
  }
  copyFileSync(TEMPLATE.empty, TEMPLATE.emptyBackup);
  toRollbackJournal(TEMPLATE.emptyBackup);
  copyFileSync(TEMPLATE.full, TEMPLATE.heldBackup);
  toRollbackJournal(TEMPLATE.heldBackup);
});

afterAll(() => {
  if (TEMPLATE.dir !== '') rmSync(TEMPLATE.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** Puts a ledger file in the rollback-journal mode (so reading it leaves no `-wal` or `-shm` file beside it), with one table more when `extraTable` is named. */
function toRollbackJournal(file: string, extraTable?: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = DELETE');
    if (extraTable !== undefined) db.exec(`CREATE TABLE ${extraTable} (id INTEGER)`);
  } finally {
    db.close();
  }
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

/** Puts a file in `ledger-backups` (making the folder if need be). */
function put(name: string, content = 'x'): void {
  mkdirSync(BACKUPS(), { recursive: true });
  writeFileSync(`${BACKUPS()}/${name}`, content);
}

function rows(db: DatabaseSync, sql: string): unknown[] {
  return db.prepare(sql).all();
}

describe('the first backup', () => {
  it('is made into ledger-backups as ledger-daily-<UTC stamp of now>.db, with no .partial left', () => {
    const store = fullStore();
    expect(existsSync(BACKUPS())).toBe(false);
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(readdirSync(BACKUPS())).toEqual(['ledger-daily-20261118T090507Z.db']);
  });

  it('opens read-only and holds the same fills, conflicts, records and meta, and passes quick_check', () => {
    const store = fullStore();
    expect(store.backUpDaily(NOW)).toBe('made');
    const live = new DatabaseSync(tmp.file('sub', 'ledger.db'), { readOnly: true });
    const copy = new DatabaseSync(`${BACKUPS()}/ledger-daily-20261118T090507Z.db`, { readOnly: true });
    try {
      for (const table of ['fills', 'fill_conflicts', 'records', 'meta']) {
        const sql = table === 'meta' ? 'SELECT * FROM meta ORDER BY key' : `SELECT * FROM ${table} ORDER BY rowid`;
        const want = rows(live, sql);
        expect(want.length).toBeGreaterThan(0);
        expect(rows(copy, sql)).toEqual(want);
      }
      expect(rows(copy, 'SELECT COUNT(*) AS n FROM fills')).toEqual([{ n: 2 }]);
      expect(rows(copy, 'SELECT COUNT(*) AS n FROM fill_conflicts')).toEqual([{ n: 2 }]);
      expect(rows(copy, 'SELECT COUNT(*) AS n FROM records')).toEqual([{ n: 4 }]);
      expect(rows(copy, "SELECT DISTINCT kind FROM records ORDER BY kind")).toEqual([{ kind: 'deposit' }, { kind: 'settlement' }, { kind: 'withdrawal' }]);
      expect(rows(copy, "SELECT value FROM meta WHERE key = 'schema_version'")).toEqual([{ value: '5' }]);
      expect(rows(copy, "SELECT value FROM meta WHERE key = 'environment'")).toEqual([{ value: 'production' }]);
      expect(rows(copy, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }]);
    } finally {
      live.close();
      copy.close();
    }
  });

  it('with the fill catch-up\'s mark in meta (step 10a): is made (not made-kept), holds the key, and passes quick_check', () => {
    const store = fullStore();
    store.setFillMarkMs(1_800_000_000_123);
    expect(store.backUpDaily(NOW)).toBe('made');
    const copy = new DatabaseSync(`${BACKUPS()}/ledger-daily-20261118T090507Z.db`, { readOnly: true });
    try {
      expect(rows(copy, 'SELECT key, value FROM meta ORDER BY key')).toEqual([
        { key: 'environment', value: 'production' },
        { key: 'fill_catchup_mark_ms', value: '1800000000123' },
        { key: 'schema_version', value: '5' },
      ]);
      expect(rows(copy, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }]);
    } finally {
      copy.close();
    }
    expect(readdirSync(BACKUPS())).toEqual(['ledger-daily-20261118T090507Z.db']);
  });

  it('is made from an empty ledger too', () => {
    const store = open();
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(readdirSync(BACKUPS())).toEqual(['ledger-daily-20261118T090507Z.db']);
  });
});

describe('the due rule', () => {
  const T = Date.UTC(2026, 10, 17, 9, 5, 7);

  it.each([
    ['the same second as now', T, 'not-due'],
    ['a second after the name', T + 1000, 'not-due'],
    ['a millisecond before 24 hours on', T + DAY - 1, 'not-due'],
    ['exactly 24 hours on', T + DAY, 'made'],
    ['a day and an hour on', T + DAY + 3_600_000, 'made'],
  ] as const)('with a daily backup named for t, a call at %s is %s', (_label, now, want) => {
    const store = fullStore();
    putHeld(dailyName(T));
    expect(store.backUpDaily(now)).toBe(want);
    const expected = want === 'made' ? [dailyName(T), dailyName(now)].sort() : [dailyName(T)];
    expect(listing()).toEqual(expected);
  });

  it('is not due at the moment of the name, and makes nothing', () => {
    const store = fullStore();
    put(dailyName(T));
    expect(store.backUpDaily(T)).toBe('not-due');
    expect(listing()).toEqual([dailyName(T)]);
  });

  it('is not due when a second call comes straight after the first', () => {
    const store = fullStore();
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(store.backUpDaily(NOW + 60_000)).toBe('not-due');
    expect(listing()).toEqual([dailyName(NOW)]);
  });

  it('does not count a backup whose name carries a time later than now (a clock that went back)', () => {
    const store = fullStore();
    putHeld(dailyName(NOW + 1000));
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([dailyName(NOW), dailyName(NOW + 1000)].sort());
  });
});

describe('names that only look like daily backups', () => {
  const NOW_STAMP = '20261118T090000Z';
  const lookalikes = [
    'ledger-daily-20261340T090000Z.db', // month 13
    'ledger-daily-20260230T090000Z.db', // 30 February
    'ledger-daily-20261118T240000Z.db', // hour 24
    'ledger-daily-20261118T0900Z.db', // a short stamp
    `ledger-daily-${NOW_STAMP}.db.bak`, // a different extension
    `ledger-daily-${NOW_STAMP}.db.partial.bak`,
    `ledger-weekly-${NOW_STAMP}.db`, // a different prefix
    `xledger-daily-${NOW_STAMP}.db`,
    `ledger-daily-${NOW_STAMP}.DB`,
    `ledger-v1-before-v2-${NOW_STAMP}.db`, // a migration backup
    `ledger-v2-before-v3-${NOW_STAMP}.db`,
    `ledger-v3-before-v4-${NOW_STAMP}.db`,
    `ledger-v1-before-v4-${NOW_STAMP}.db`,
    `ledger-v2-before-v4-${NOW_STAMP}.db`,
    `ledger-v4-before-v5-${NOW_STAMP}.db`,
  ];

  it.each(lookalikes)('%s does not count as a daily backup', (name) => {
    const store = fullStore();
    put(name);
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([name, dailyName(NOW)].sort());
  });

  it('are never pruned, however many there are, while the real ones are', () => {
    const store = fullStore();
    for (const n of lookalikes) put(n);
    const older = [NOW - 5 * DAY, NOW - 4 * DAY, NOW - 3 * DAY].map(dailyName);
    for (const n of older) putHeld(n);
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([...lookalikes, dailyName(NOW), older[1]!, older[2]!].sort());
  });
});

describe('keeping 3', () => {
  it('keeps the newest 3 after four successive days, and leaves the migration backups and other files alone', () => {
    const store = fullStore();
    const others = ['ledger-v1-before-v2-20261101T000000Z.db', 'ledger-v1-before-v2-20261102T000000Z.db', 'ledger-v1-before-v2-20261103T000000Z.db', 'notes.txt'];
    for (const n of others) put(n);
    const days = [0, 1, 2, 3].map((d) => NOW + d * DAY);
    for (const d of days) expect(store.backUpDaily(d)).toBe('made');
    expect(listing()).toEqual([...others, ...days.slice(1).map(dailyName)].sort());
  });

  it('ranks later-named backups below every real one: with two ahead and one earlier, the new one, the earlier and the later-named ahead are kept, the other ahead is deleted', () => {
    const store = fullStore();
    const older = dailyName(NOW - 3 * DAY);
    const future1 = dailyName(NOW + 3_600_000);
    const future2 = dailyName(NOW + 2 * 3_600_000);
    putHeld(older);
    putHeld(future1);
    putHeld(future2);
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([dailyName(NOW), older, future2].sort());
  });

  it('is not crowded out of its real history by a clock that ran ahead once: the new one and the two newest real ones are kept, the future-named one is deleted', () => {
    const store = fullStore();
    const future = dailyName(NOW + 400 * DAY);
    const real = [NOW - 2 * DAY, NOW - 3 * DAY, NOW - 4 * DAY].map(dailyName);
    putHeld(future);
    for (const n of real) putHeld(n);
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([dailyName(NOW), real[0]!, real[1]!].sort());
  });

  it('counts a name a millisecond later than nowMs as ahead (ranked below the real ones), and a name exactly 24 hours before nowMs as real', () => {
    const store = fullStore();
    const now = Date.UTC(2026, 10, 18, 9, 5, 7, 999); // the new name is for 09:05:07, so 09:05:08 is 1 ms later than now
    const ahead = dailyName(now + 1);
    const exactlyADayBack = dailyName(now - DAY - 999); // 09:05:07 the day before, the stamp of exactly 24 hours back: due, and real
    const real = dailyName(now - 3 * DAY);
    putHeld(ahead);
    putHeld(exactlyADayBack);
    putHeld(real);
    expect(store.backUpDaily(now)).toBe('made');
    expect(listing()).toEqual([dailyName(now), exactlyADayBack, real].sort());
  });

  it('keeps the new one even when it is the oldest of the daily names', () => {
    const store = fullStore();
    const f = [NOW + 3_600_000, NOW + 2 * 3_600_000, NOW + 3 * 3_600_000].map(dailyName);
    for (const n of f) putHeld(n);
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([dailyName(NOW), f[1]!, f[2]!].sort());
  });
});

/** What a backup's own ledger gets: the fills and records added to a store opened on a file of its own. */
type Build = (store: LedgerStore) => void;

let builtCount = 0;

/**
 * Makes a ledger file with the real layout (opened by `LedgerStore`, outside `ledger-backups`) holding what `base` holds (a copy of a
 * template: `TEMPLATE.empty`, no rows, or `TEMPLATE.full`, what `addFull` adds) and then what `build` adds, and returns its path.
 */
function builtFile(build: Build, base: string = TEMPLATE.empty): string {
  const file = tmp.file('built', `ledger-${builtCount++}.db`);
  mkdirSync(path.dirname(file), { recursive: true });
  copyFileSync(base, file);
  const store = LedgerStore.open(file, 'production');
  try {
    build(store);
  } finally {
    store.close();
  }
  return file;
}

/**
 * Puts a daily backup in `ledger-backups`: a copy of a ledger file with the real layout (all fact columns, the triggers, `meta`, the
 * sequence table) holding what `build` adds, in the rollback-journal mode (so reading it leaves no `-wal` or `-shm` file in the listing),
 * and with one table more when `extraTable` is named. With no `build`, a copy of `TEMPLATE.emptyBackup` (no rows).
 */
function putBackup(name: string, build?: Build, extraTable?: string): void {
  putBackupOn(TEMPLATE.empty, TEMPLATE.emptyBackup, name, build, extraTable);
}

/** The same as {@link putBackup}, the backup's ledger holding what `addFull` adds first and then what `build` adds (`addFull` then `build`, as one build). */
function putFullBackup(name: string, build?: Build, extraTable?: string): void {
  putBackupOn(TEMPLATE.full, TEMPLATE.heldBackup, name, build, extraTable);
}

/** Puts the backup: a copy of `ready` when there is nothing to add, else one built on `base` and put in the rollback-journal mode. */
function putBackupOn(base: string, ready: string, name: string, build: Build | undefined, extraTable: string | undefined): void {
  mkdirSync(BACKUPS(), { recursive: true });
  const target = `${BACKUPS()}/${name}`;
  copyFileSync(build === undefined ? ready : builtFile(build, base), target);
  if (build !== undefined || extraTable !== undefined) toRollbackJournal(target, extraTable);
}

/** A daily backup holding exactly what the live ledger of `fullStore()` holds (built the same way, from the same inputs: a copy of `TEMPLATE.heldBackup`). */
function putHeld(name: string): void {
  putFullBackup(name);
}

/** The fact columns the prune reads from a backup's fills. */
const FACT_COLUMNS = ['trade_id', 'order_id', 'ticker', 'is_taker', 'outcome_side', 'yes_price', 'count', 'fee', 'ts_ms', 'client_order_id', 'book_side', 'purchased_side', 'action', 'post_position', 'subaccount', 'exchange_index'];

describe('an older daily backup beyond the newest 3 is deleted only when the live file holds every row of it (KaDesk\'s decision 24 point 1)', () => {
  /** The oldest name, the one beyond the newest 3 (the new one and these two newer are kept). */
  const TARGET = dailyName(NOW - 6 * DAY);
  const NEWER = [NOW - 3 * DAY, NOW - 2 * DAY].map(dailyName);

  /** Makes the backup now and checks the result, the target's fate and that the newer ones and the new one are there. */
  function expectOutcome(store: LedgerStore, result: 'made' | 'made-kept', targetKept: boolean): void {
    expect(store.backUpDaily(NOW)).toBe(result);
    expect(listing()).toEqual([...(targetKept ? [TARGET] : []), ...NEWER, dailyName(NOW)].sort());
  }

  function setUp(): { store: LedgerStore } {
    const store = fullStore();
    for (const n of NEWER) putHeld(n);
    return { store };
  }

  /** The same, with a live ledger holding only what `live` adds (and an empty backup for each of the newer ones). */
  function setUpLive(live: Build): { store: LedgerStore } {
    const store = emptyStore();
    live(store);
    for (const n of NEWER) putBackup(n);
    return { store };
  }

  it('holds the rows the tests below rely on: 2 fills, 2 kept copies and 4 records', () => {
    const store = fullStore();
    const live = new DatabaseSync(tmp.file('sub', 'ledger.db'), { readOnly: true });
    try {
      expect(rows(live, 'SELECT COUNT(*) AS n FROM fill_conflicts')).toEqual([{ n: 2 }]); // a conflict and an extra
    } finally {
      live.close();
    }
    expect([store.fillCount(), store.recordCount()]).toEqual([2, 4]);
  });

  it('with every fill, kept copy and record held by the live file (and meta and a sequence table beside them): deleted, and the result is made', () => {
    const { store } = setUp();
    putHeld(TARGET);
    const copy = new DatabaseSync(`${BACKUPS()}/${TARGET}`, { readOnly: true });
    try {
      expect(rows(copy, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((r) => (r as { name: string }).name)).toEqual(['audit_log', 'fill_conflicts', 'fills', 'meta', 'order_events', 'records', 'sqlite_sequence']);
    } finally {
      copy.close();
    }
    expectOutcome(store, 'made', false);
  });

  it('with the fill catch-up\'s mark in its meta (another value than the live file\'s, step 10a): deleted, as meta holds nothing of the owner\'s', () => {
    const { store } = setUp();
    store.setFillMarkMs(1_800_000_000_123);
    putFullBackup(TARGET, (s) => {
      s.setFillMarkMs(1_700_000_000_000);
    });
    expectOutcome(store, 'made', false);
  });

  it('with only some of the live rows (a subset): deleted', () => {
    const { store } = setUp();
    putBackup(TARGET, (s) => {
      s.addFill(fill('t-1'));
      s.addFill(fill('t-1', { yesPrice: 5100 }));
      s.addRecord(rec({ kind: 'withdrawal', key: 'wd-1', raw: '{"id":"wd-1"}' }));
    });
    expectOutcome(store, 'made', false);
  });

  it('with no rows at all (empty tables): deleted', () => {
    const { store } = setUp();
    putBackup(TARGET);
    expectOutcome(store, 'made', false);
  });

  it('with only some of the tables (the rest absent), a hand-written fills table with every fact column: deleted when what it holds is held', () => {
    const { store } = setUp();
    const live = new DatabaseSync(tmp.file('sub', 'ledger.db'), { readOnly: true });
    let facts: Array<Record<string, string | number | null>>;
    try {
      facts = live.prepare(`SELECT ${FACT_COLUMNS.join(', ')} FROM fills WHERE trade_id = 't-1'`).all() as Array<Record<string, string | number | null>>;
    } finally {
      live.close();
    }
    expect(facts).toHaveLength(1);
    mkdirSync(BACKUPS(), { recursive: true });
    const db = new DatabaseSync(`${BACKUPS()}/${TARGET}`);
    try {
      db.exec(`CREATE TABLE fills (${FACT_COLUMNS.join(', ')})`);
      db.prepare(`INSERT INTO fills (${FACT_COLUMNS.join(', ')}) VALUES (${FACT_COLUMNS.map((c) => `:${c}`).join(', ')})`).run(facts[0]!);
    } finally {
      db.close();
    }
    expectOutcome(store, 'made', false);
  });

  it('with only some of the tables, a fills table with its key column alone (the facts can\'t be read): kept, and the result is made-kept', () => {
    const { store } = setUp();
    mkdirSync(BACKUPS(), { recursive: true });
    const db = new DatabaseSync(`${BACKUPS()}/${TARGET}`);
    try {
      db.exec('CREATE TABLE fills (trade_id TEXT NOT NULL PRIMARY KEY)');
      db.prepare('INSERT INTO fills (trade_id) VALUES (?)').run('t-1');
    } finally {
      db.close();
    }
    expectOutcome(store, 'made-kept', true);
  });

  it('with a fill the live file lacks (by trade ID): kept, and the result is made-kept', () => {
    const { store } = setUp();
    putFullBackup(TARGET, (s) => {
      s.addFill(fill('t-gone'));
    });
    expectOutcome(store, 'made-kept', true);
  });

  it('with a fill the live file lacks and no other row: kept', () => {
    const { store } = setUp();
    putBackup(TARGET, (s) => void s.addFill(fill('t-gone')));
    expectOutcome(store, 'made-kept', true);
  });

  it('with a kept copy the live file lacks (the same trade ID, other facts): kept', () => {
    const { store } = setUp();
    putFullBackup(TARGET, (s) => {
      expect(s.addFill(fill('t-1', { yesPrice: 5200 }))).toBe('conflict');
    });
    expectOutcome(store, 'made-kept', true);
  });

  it('with a trade and its kept copy under another trade ID (the same facts as ones the live file holds, but for the trade ID): kept', () => {
    const { store } = setUp();
    putFullBackup(TARGET, (s) => {
      s.addFill(fill('t-other'));
      expect(s.addFill(fill('t-other', { yesPrice: 5100 }))).toBe('conflict');
    });
    expectOutcome(store, 'made-kept', true);
  });

  it('with a record version the live file lacks (the same kind and key, other raw): kept', () => {
    const { store } = setUp();
    putFullBackup(TARGET, (s) => {
      expect(s.addRecord(rec({ raw: '{"id":"dep-1","status":"cancelled"}', receivedAtMs: 1_800_000_003_000 }))).toBe('changed');
    });
    expectOutcome(store, 'made-kept', true);
  });

  it('with a record whose raw text the live file holds, but under another kind: not held, kept', () => {
    const { store } = setUp();
    putBackup(TARGET, (s) => void s.addRecord(rec({ kind: 'credit' })));
    expectOutcome(store, 'made-kept', true);
  });

  it('with a record whose raw text the live file holds, but under another key: not held, kept', () => {
    const { store } = setUp();
    putBackup(TARGET, (s) => void s.addRecord(rec({ key: 'dep-other' })));
    expectOutcome(store, 'made-kept', true);
  });

  it('with a record the live file holds under another raw text (a record changed since): not held, kept', () => {
    const { store } = setUp();
    // the live file holds dep-1 as pending and complete, and nothing else under deposit/dep-1
    putBackup(TARGET, (s) => void s.addRecord(rec({ raw: '{"id":"dep-1","status":"pending","note":"another text"}' })));
    expectOutcome(store, 'made-kept', true);
  });

  describe('a fill of the backup is held by its facts (KaDesk\'s decision 24 point 1)', () => {
    /** Live: what `live` adds. The backup: its one fill, `fill('t-1')` with the facts `backup` changes. Whether the backup is kept or deleted. */
    function check(live: Build, backup: Partial<LedgerFillInput['fill']>, targetKept: boolean): void {
      const { store } = setUpLive(live);
      putBackup(TARGET, (s) => void s.addFill(fill('t-1', backup)));
      expectOutcome(store, targetKept ? 'made-kept' : 'made', targetKept);
    }

    it('the same facts as the live copy: held, deleted', () => {
      check((s) => void s.addFill(fill('t-1')), {}, false);
    });

    it('one fact different (the fee): kept', () => {
      check((s) => void s.addFill(fill('t-1')), { fee: 71 }, true);
    });

    it('one fact different (the price), though the live file holds another copy of the trade: kept', () => {
      check((s) => void s.addFill(fill('t-1', { yesPrice: 5100 })), { yesPrice: 5200 }, true);
    });

    it('the facts held only by a kept copy (in fill_conflicts, not in fills): held, deleted', () => {
      check(
        (s) => {
          expect(s.addFill(fill('t-1'))).toBe('added');
          expect(s.addFill(fill('t-1', { yesPrice: 5100 }))).toBe('conflict');
        },
        { yesPrice: 5100 },
        false,
      );
    });

    it('lacking an optional fact the live copy has: held, deleted', () => {
      check((s) => void s.addFill(fill('t-1', { subaccount: 3, clientOrderId: 'c-1' })), {}, false);
    });

    it('an optional fact the live copy lacks: kept', () => {
      check((s) => void s.addFill(fill('t-1')), { subaccount: 3 }, true);
    });

    it('an optional fact the live copy has differently: kept', () => {
      check((s) => void s.addFill(fill('t-1', { subaccount: 2 })), { subaccount: 3 }, true);
    });

    it('an optional fact the live copy has the same: held, deleted', () => {
      check((s) => void s.addFill(fill('t-1', { subaccount: 3 })), { subaccount: 3 }, false);
    });

    it.each([
      ['orderId', 'order-2'],
      ['ticker', 'KXTEST-2'],
      ['isTaker', false],
      ['outcomeSide', 'no'],
      ['count', 200],
    ] as const)('one required fact different (%s): kept, and the result is made-kept', (name, other) => {
      check((s) => void s.addFill(fill('t-1')), { [name]: other }, true);
    });

    it.each([
      ['clientOrderId', 'c-1', 'c-2'],
      ['bookSide', 'bid', 'ask'],
      ['purchasedSide', 'yes', 'no'],
      ['action', 'buy', 'sell'],
      ['postPosition', 100, 200],
      ['subaccount', 2, 3],
      ['exchangeIndex', 1, 2],
    ] as const)('the optional fact %s: the backup\'s copy has one value and the live copy another: kept', (name, value, otherValue) => {
      check((s) => void s.addFill(fill('t-1', { [name]: otherValue })), { [name]: value }, true);
    });

    it.each([
      ['clientOrderId', 'c-1'],
      ['bookSide', 'bid'],
      ['purchasedSide', 'yes'],
      ['action', 'buy'],
      ['postPosition', 100],
      ['subaccount', 2],
      ['exchangeIndex', 1],
    ] as const)('the optional fact %s: the backup\'s copy has it and the live copy lacks it: kept', (name, value) => {
      check((s) => void s.addFill(fill('t-1')), { [name]: value }, true);
    });

    it.each([
      ['clientOrderId', 'c-1'],
      ['bookSide', 'bid'],
      ['purchasedSide', 'yes'],
      ['action', 'buy'],
      ['postPosition', 100],
      ['subaccount', 2],
      ['exchangeIndex', 1],
    ] as const)('the optional fact %s: the backup\'s copy lacks it and the live copy has it: held, deleted', (name, value) => {
      check((s) => void s.addFill(fill('t-1', { [name]: value })), {}, false);
    });

    it.each([
      ['clientOrderId', 'c-1'],
      ['bookSide', 'bid'],
      ['purchasedSide', 'yes'],
      ['action', 'buy'],
      ['postPosition', 100],
      ['subaccount', 2],
      ['exchangeIndex', 1],
    ] as const)('the optional fact %s: both copies have the same value: held, deleted', (name, value) => {
      check((s) => void s.addFill(fill('t-1', { [name]: value })), { [name]: value }, false);
    });

    it('a time in the same second as the live copy\'s: held, deleted', () => {
      check((s) => void s.addFill(fill('t-1')), { tsMs: 1_800_000_000_999 }, false);
    });

    it('a time in another second (a millisecond before the live copy\'s second): kept', () => {
      check((s) => void s.addFill(fill('t-1')), { tsMs: 1_799_999_999_999 }, true);
    });

    it('a time in another second (the next one): kept', () => {
      check((s) => void s.addFill(fill('t-1')), { tsMs: 1_800_000_001_000 }, true);
    });

    it('a kept copy of the backup is held the same way: by its facts, in either of the live file\'s tables', () => {
      const { store } = setUpLive((s) => {
        s.addFill(fill('t-1'));
        s.addFill(fill('t-1', { yesPrice: 5100 }));
      });
      putBackup(TARGET, (s) => {
        s.addFill(fill('t-1', { yesPrice: 5100 }));
        expect(s.addFill(fill('t-1'))).toBe('conflict');
      });
      expectOutcome(store, 'made', false);
    });
  });

  it('a file with a daily name that is not a SQLite database: kept, and the result is made-kept', () => {
    const { store } = setUp();
    put(TARGET, 'this is not a SQLite database, only some text that is long enough to be read as a header '.repeat(20));
    expectOutcome(store, 'made-kept', true);
  });

  it('a daily-named directory (it can\'t be read as a database): kept, and the result is made-kept', () => {
    const { store } = setUp();
    mkdirSync(`${BACKUPS()}/${TARGET}`, { recursive: true });
    expectOutcome(store, 'made-kept', true);
  });

  it.each(['notes', 'journal'])('a backup with a table more (%s), though every row of the others is held: kept, and the result is made-kept', (extra) => {
    const { store } = setUp();
    putFullBackup(TARGET, undefined, extra);
    expectOutcome(store, 'made-kept', true);
  });

  describe('a backup\'s audit rows are held when the live file has a row with the same time, source, kind, order key, ticker, outcome and code (version 5)', () => {
    const KEY = '3f2b8c1e-9d4a-4e7b-8a61-5c0d2e9f7a13';
    const AUDIT = { atMs: ORDER_AT, source: 'core', kind: 'intent', orderKey: KEY, ticker: 'KXTEST-1', outcome: 'refused', code: 'cap_exceeded' } as const;

    function check(live: Build, backup: Build, targetKept: boolean): void {
      const { store } = setUp();
      live(store);
      putFullBackup(TARGET, backup);
      expectOutcome(store, targetKept ? 'made-kept' : 'made', targetKept);
    }

    it('an audit row the live file lacks: kept, and the result is made-kept', () => {
      check(
        () => undefined,
        (s) => expect(s.addAudit(AUDIT)).toBe('added'),
        true,
      );
    });

    it('the same audit row in both (the receipt time and the id are the store\'s own): deleted, and the result is made', () => {
      check(
        (s) => expect(s.addAudit(AUDIT)).toBe('added'),
        (s) => expect(s.addAudit(AUDIT)).toBe('added'),
        false,
      );
    });

    it('a subset of the live file\'s audit rows: deleted', () => {
      check(
        (s) => {
          expect(s.addAudit(AUDIT)).toBe('added');
          expect(s.addAudit({ atMs: ORDER_AT + 1, source: 'main', kind: 'lock', outcome: 'locked' })).toBe('added');
        },
        (s) => expect(s.addAudit(AUDIT)).toBe('added'),
        false,
      );
    });

    // The store refuses `main` with an intent, so a row that differs in the source alone is put into the backup file directly.
    it('an audit row the live file holds but for the source (written straight into the backup): kept, and the result is made-kept', () => {
      const { store } = setUp();
      expect(store.addAudit(AUDIT)).toBe('added');
      putFullBackup(TARGET);
      const db = new DatabaseSync(`${BACKUPS()}/${TARGET}`);
      try {
        db.prepare('INSERT INTO audit_log (at_ms, source, kind, order_key, ticker, outcome, code, received_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          AUDIT.atMs, 'main', AUDIT.kind, AUDIT.orderKey, AUDIT.ticker, AUDIT.outcome, AUDIT.code, AUDIT.atMs,
        );
      } finally {
        db.close();
      }
      expectOutcome(store, 'made-kept', true);
    });

    // An absent order key, ticker or code is NULL in both files, and NULL = NULL is not true: these rows are held only by IS.
    it.each([
      ['an order key absent', { orderKey: undefined }],
      ['a code absent', { code: undefined }],
      ['a ticker and a code absent', { ticker: undefined, code: undefined }],
      ['an order key, a ticker and a code absent', { orderKey: undefined, ticker: undefined, code: undefined }],
    ] as const)('the same audit row with %s in both: deleted, and the result is made', (_label, over) => {
      const row = { ...AUDIT, ...over };
      check(
        (s) => expect(s.addAudit(row)).toBe('added'),
        (s) => expect(s.addAudit(row)).toBe('added'),
        false,
      );
    });

    it('the same main audit row (no order key, ticker or code) in both: deleted, and the result is made', () => {
      const row = { atMs: ORDER_AT + 1, source: 'main', kind: 'lock', outcome: 'locked' } as const;
      check(
        (s) => expect(s.addAudit(row)).toBe('added'),
        (s) => expect(s.addAudit(row)).toBe('added'),
        false,
      );
    });

    it.each([
      ['the time', { atMs: ORDER_AT + 1 }],
      ['the kind', { kind: 'cancel' }],
      ['the order key', { orderKey: '8a1c5d7e-2b3f-4c90-9e6d-1f4a7b2c3d58' }],
      ['the ticker', { ticker: 'KXTEST-2' }],
      ['the outcome', { outcome: 'placed' }],
      ['the code', { code: 'market_closed' }],
      ['the code being absent', { code: undefined }],
      ['the order key being absent', { orderKey: undefined }],
    ] as const)('an audit row the live file holds but for %s: kept, and the result is made-kept', (_label, over) => {
      check(
        (s) => expect(s.addAudit(AUDIT)).toBe('added'),
        (s) => expect(s.addAudit({ ...AUDIT, ...over })).toBe('added'),
        true,
      );
    });
  });

  describe('a backup\'s order events are held when the live file has a row with the same order_key, kind, at_ms and every other column', () => {
    const KEY = '3f2b8c1e-9d4a-4e7b-8a61-5c0d2e9f7a13';
    const KEY_2 = '8a1c5d7e-2b3f-4c90-9e6d-1f4a7b2c3d58';
    const ACCEPTED = { orderKey: KEY, kind: 'accepted', atMs: ORDER_AT + 1_000, orderId: 'kalshi-order-1' } as const;
    const REFUSED = { orderKey: KEY_2, kind: 'refused', atMs: ORDER_AT + 2_000, code: 'insufficient_balance' } as const;

    /** Live: `store` after what `live` adds. The backup: `addFull` and what `backup` adds. Whether the backup is kept. */
    function check(live: Build, backup: Build, targetKept: boolean): void {
      const { store } = setUp();
      live(store);
      putFullBackup(TARGET, backup);
      expectOutcome(store, targetKept ? 'made-kept' : 'made', targetKept);
    }

    it('an order event the live file lacks: kept, and the result is made-kept', () => {
      check(
        () => undefined,
        (s) => expect(s.commitOrder(order())).toBe('committed'),
        true,
      );
    });

    it('an order event the live file lacks, in a backup with nothing else but orders: kept', () => {
      const { store } = setUp();
      putBackup(TARGET, (s) => expect(s.commitOrder(order())).toBe('committed'));
      expectOutcome(store, 'made-kept', true);
    });

    it('a committed order the live file holds (the same rows): deleted, and the result is made', () => {
      check(
        (s) => expect(s.commitOrder(order())).toBe('committed'),
        (s) => expect(s.commitOrder(order())).toBe('committed'),
        false,
      );
    });

    it('an order with its later steps, all of them rows the live file holds: deleted', () => {
      const both = (s: LedgerStore): void => {
        expect(s.commitOrder(order())).toBe('committed');
        expect(s.addOrderStep(ACCEPTED)).toBe('added');
        expect(s.commitOrder(order({ orderKey: KEY_2, atMs: ORDER_AT + 1_500 }))).toBe('committed');
        expect(s.addOrderStep(REFUSED)).toBe('added');
      };
      check(both, both, false);
    });

    it('an order with a step the live file lacks (its commit is held): kept', () => {
      check(
        (s) => expect(s.commitOrder(order())).toBe('committed'),
        (s) => {
          expect(s.commitOrder(order())).toBe('committed');
          expect(s.addOrderStep(ACCEPTED)).toBe('added');
        },
        true,
      );
    });

    it('only some of the live file\'s order events (a subset): deleted', () => {
      check(
        (s) => {
          expect(s.commitOrder(order())).toBe('committed');
          expect(s.addOrderStep(ACCEPTED)).toBe('added');
        },
        (s) => expect(s.commitOrder(order())).toBe('committed'),
        false,
      );
    });

    it.each([
      ['the order key', { orderKey: KEY_2 }],
      ['the time', { atMs: ORDER_AT + 1 }],
      ['the source', { source: 'kalshi' }],
      ['the subaccount', { subaccount: 3 }],
      ['the ticker', { ticker: 'KXTEST-2' }],
      ['the event ticker', { eventTicker: 'KXOTHER' }],
      ['the book side', { bookSide: 'ask' }],
      ['the price', { yesPrice: 5100 }],
      ['the count', { count: 200 }],
      ['whether it closes at once', { immediateClose: true }],
      ['the most cost', { maxCost: 500_001 }],
      ['the most fee', { maxFee: 17_501 }],
      ['the local date', { localDate: '2026-11-19' }],
    ] as const)('a committed order the live file holds but for %s: kept, and the result is made-kept', (_label, over) => {
      check(
        (s) => expect(s.commitOrder(order())).toBe('committed'),
        (s) => expect(s.commitOrder(order(over))).toBe('committed'),
        true,
      );
    });

    it('a step the live file holds but for its Kalshi order ID: kept', () => {
      check(
        (s) => {
          expect(s.commitOrder(order())).toBe('committed');
          expect(s.addOrderStep(ACCEPTED)).toBe('added');
        },
        (s) => {
          expect(s.commitOrder(order())).toBe('committed');
          expect(s.addOrderStep({ ...ACCEPTED, orderId: 'kalshi-order-2' })).toBe('added');
        },
        true,
      );
    });

    it('a step the live file holds but for its code: kept', () => {
      check(
        (s) => {
          expect(s.commitOrder(order({ orderKey: KEY_2 }))).toBe('committed');
          expect(s.addOrderStep(REFUSED)).toBe('added');
        },
        (s) => {
          expect(s.commitOrder(order({ orderKey: KEY_2 }))).toBe('committed');
          expect(s.addOrderStep({ ...REFUSED, code: 'market_closed' })).toBe('added');
        },
        true,
      );
    });

    it('a step the live file holds with a NULL where the backup\'s has a value (a code on a step the live one has none): kept', () => {
      check(
        (s) => {
          expect(s.commitOrder(order())).toBe('committed');
          expect(s.addOrderStep({ orderKey: KEY, kind: 'canceled', atMs: ORDER_AT + 3_000 })).toBe('added');
        },
        (s) => {
          expect(s.commitOrder(order())).toBe('committed');
          expect(s.addOrderStep({ orderKey: KEY, kind: 'canceled', atMs: ORDER_AT + 3_000, code: 'cancelled_by_user' })).toBe('added');
        },
        true,
      );
    });

    it('a step the live file holds but for its kind (the same order key, time, order ID and code): kept', () => {
      check(
        (s) => {
          expect(s.commitOrder(order())).toBe('committed');
          expect(s.addOrderStep(ACCEPTED)).toBe('added');
        },
        (s) => {
          expect(s.commitOrder(order())).toBe('committed');
          expect(s.addOrderStep({ ...ACCEPTED, kind: 'unknown' })).toBe('added');
        },
        true,
      );
    });

    it('a step whose NULLs the live file shares (an unknown-outcome step with no order ID and no code): deleted', () => {
      const both = (s: LedgerStore): void => {
        expect(s.commitOrder(order())).toBe('committed');
        expect(s.addOrderStep({ orderKey: KEY, kind: 'unknown', atMs: ORDER_AT + 500 })).toBe('added');
      };
      check(both, both, false);
    });
  });

  it('a backup named for a time later than now (a clock that ran ahead) is looked into like the rest: kept when the live file lacks a row of it', () => {
    const { store } = setUp();
    const future = dailyName(NOW + DAY);
    putBackup(future, (s) => void s.addFill(fill('t-gone')));
    expect(store.backUpDaily(NOW)).toBe('made-kept');
    expect(listing()).toEqual([future, ...NEWER, dailyName(NOW)].sort());
  });

  it('a lacking and an unreadable backup beyond the newest 3 beside held ones: the held ones are deleted, the others kept, and the result is made-kept', () => {
    const { store } = setUp();
    const lacking = dailyName(NOW - 7 * DAY);
    const garbage = dailyName(NOW - 8 * DAY);
    const heldOne = dailyName(NOW - 9 * DAY);
    putHeld(TARGET); // held: deleted
    putBackup(lacking, (s) => void s.addFill(fill('t-gone')));
    put(garbage, 'garbage '.repeat(500));
    putHeld(heldOne);
    expect(store.backUpDaily(NOW)).toBe('made-kept');
    expect(listing()).toEqual([lacking, garbage, ...NEWER, dailyName(NOW)].sort());
  });

  it('a backup within the newest 3 is never deleted, whatever it holds, but one that lacks a row of the live file is told at once (the result is made-kept): a lacking one, a garbage one', () => {
    const store = fullStore();
    const lacking = dailyName(NOW - 3 * DAY);
    const garbage = dailyName(NOW - 2 * DAY);
    putBackup(lacking, (s) => void s.addFill(fill('t-gone')));
    put(garbage, 'garbage '.repeat(500));
    expect(store.backUpDaily(NOW)).toBe('made-kept');
    expect(listing()).toEqual([lacking, garbage, dailyName(NOW)].sort());
  });

  it.each([
    ['a lacking one', (n: string) => putBackup(n, (s) => void s.addFill(fill('t-gone')))],
    ['an unreadable one', (n: string) => put(n, 'garbage '.repeat(500))],
    ['a fill with one fact different', (n: string) => putBackup(n, (s) => void s.addFill(fill('t-1', { fee: 71 })))],
  ])('among the newest 3, %s makes the result made-kept, and is never deleted, in either place', (_label, make) => {
    for (const age of [2, 3]) {
      const store = fullStore();
      const other = dailyName(NOW - (age === 2 ? 3 : 2) * DAY);
      const one = dailyName(NOW - age * DAY);
      make(one);
      putHeld(other);
      expect(store.backUpDaily(NOW)).toBe('made-kept');
      expect(listing()).toEqual([one, other, dailyName(NOW)].sort());
      store.close();
      for (const suffix of ['', '-wal', '-shm']) rmSync(tmp.file('sub', `ledger.db${suffix}`), { force: true });
      rmSync(BACKUPS(), { recursive: true });
    }
  });

  it('a held backup among the newest 3 leaves the result made, and is not deleted', () => {
    const store = fullStore();
    const a = dailyName(NOW - 3 * DAY);
    const b = dailyName(NOW - 2 * DAY);
    putHeld(a);
    putHeld(b);
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([a, b, dailyName(NOW)].sort());
  });

  it('a backup within the newest 3 is never deleted even when it holds more tables, and one beyond that is held goes (the result is made-kept: the one kept is within)', () => {
    const store = fullStore();
    const extra = dailyName(NOW - 3 * DAY);
    const mid = dailyName(NOW - 2 * DAY);
    putFullBackup(extra, undefined, 'notes');
    putBackup(mid, (s) => void s.addRecord(rec({ raw: '{"gone":true}' })));
    putHeld(TARGET);
    expect(store.backUpDaily(NOW)).toBe('made-kept');
    expect(listing()).toEqual([extra, mid, dailyName(NOW)].sort());
  });

  it('migration backups and lookalike names are never deleted or looked into: made, though they are unreadable or hold rows the live file lacks', () => {
    const { store } = setUp();
    putHeld(TARGET); // the one real beyond: held, deleted
    const migration = 'ledger-v1-before-v2-20261101T000000Z.db';
    putBackup(migration, (s) => void s.addFill(fill('t-gone')));
    const lookalikes = ['ledger-daily-20261101T000000Z.db.bak', 'ledger-daily-20261340T090000Z.db', `ledger-daily-${stampOf(NOW - 8 * DAY)}.DB`];
    for (const n of lookalikes) {
      putFullBackup(n, (s) => {
        s.addFill(fill('t-gone'));
      });
    }
    put('ledger-daily-20261102T000000Z.db.partial.old', 'garbage '.repeat(500));
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([migration, ...lookalikes, 'ledger-daily-20261102T000000Z.db.partial.old', ...NEWER, dailyName(NOW)].sort());
  });

  it('the new backup is made and checked all the same when older ones are kept: it holds what the live file holds', () => {
    const { store } = setUp();
    putBackup(TARGET, (s) => void s.addFill(fill('t-gone')));
    expect(store.backUpDaily(NOW)).toBe('made-kept');
    const copy = new DatabaseSync(`${BACKUPS()}/${dailyName(NOW)}`, { readOnly: true });
    try {
      expect(rows(copy, 'SELECT COUNT(*) AS n FROM fills')).toEqual([{ n: LIVE.fills }]);
      expect(rows(copy, 'SELECT COUNT(*) AS n FROM records')).toEqual([{ n: LIVE.records }]);
      expect(rows(copy, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }]);
    } finally {
      copy.close();
    }
  });

  it('after the kept backup is removed by hand, the next backup prunes as usual (made, keeping 3)', () => {
    const { store } = setUp();
    putBackup(TARGET, (s) => void s.addFill(fill('t-gone')));
    expect(store.backUpDaily(NOW)).toBe('made-kept');
    rmSync(`${BACKUPS()}/${TARGET}`);
    const next = NOW + DAY;
    expect(store.backUpDaily(next)).toBe('made');
    expect(listing()).toEqual([NEWER[1]!, dailyName(NOW), dailyName(next)].sort());
  });
});

/** The rows `fullStore()` holds: 2 fills, 2 kept copies, 4 records. */
const LIVE = { fills: 2, fill_conflicts: 2, records: 4 };

describe('a live ledger replaced by an older one (the restore the rule is for)', () => {
  it('keeps the newer backups day after day, until the live file holds their rows again, and then prunes them', () => {
    const days = [0, 1, 2, 3, 4, 5, 6, 7].map((d) => NOW + d * DAY);
    const store = fullStore();
    expect(store.backUpDaily(days[0]!)).toBe('made'); // the base rows
    for (const [i, extra] of ['t-a', 't-b', 't-c'].entries()) {
      expect(store.addFill(fill(extra))).toBe('added');
      expect(store.backUpDaily(days[i + 1]!)).toBe('made'); // the base rows and those added so far; the oldest is held and goes on the third
    }
    expect(listing()).toEqual([1, 2, 3].map((i) => dailyName(days[i]!)));

    // the ledger is replaced by an older one: the base rows only
    store.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(tmp.file('sub', `ledger.db${suffix}`), { force: true });
    const restored = fullStore();
    expect(restored.fillCount()).toBe(2);

    // day 4 to 6: the backups from days 1 to 3 hold fills the live file lacks, so each is kept as soon as it falls beyond the newest 3
    expect(restored.backUpDaily(days[4]!)).toBe('made-kept');
    expect(listing()).toEqual([1, 2, 3, 4].map((i) => dailyName(days[i]!)));
    expect(restored.backUpDaily(days[5]!)).toBe('made-kept');
    expect(listing()).toEqual([1, 2, 3, 4, 5].map((i) => dailyName(days[i]!)));
    expect(restored.backUpDaily(days[6]!)).toBe('made-kept');
    expect(listing()).toEqual([1, 2, 3, 4, 5, 6].map((i) => dailyName(days[i]!)));

    // the live file takes the fills again: everything beyond the newest 3 is held now, and goes
    for (const extra of ['t-a', 't-b', 't-c']) expect(restored.addFill(fill(extra))).toBe('added');
    expect(restored.backUpDaily(days[7]!)).toBe('made');
    expect(listing()).toEqual([5, 6, 7].map((i) => dailyName(days[i]!)));
  });
});

describe('the tables the prune checks (HELD_CHECKS)', () => {
  it('cover every table of a freshly opened ledger but meta and sqlite_sequence, and each query is valid against it', () => {
    open();
    const db = new DatabaseSync(tmp.file('sub', 'ledger.db'), { readOnly: true });
    try {
      const tables = (rows(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name") as Array<{ name: string }>).map((r) => r.name).filter((n) => n !== 'meta' && n !== 'sqlite_sequence');
      expect(tables.length).toBeGreaterThan(0);
      const checked = HELD_CHECKS.map(([table]) => table);
      for (const t of tables) expect(checked).toContain(t);
      for (const [table, read, find] of HELD_CHECKS) {
        expect(tables).toContain(table);
        db.prepare(read).all();
        db.prepare(find);
      }
    } finally {
      db.close();
    }
  });
});

describe('leftover .partial files', () => {
  const partials = ['ledger-daily-20261101T000000Z.db.partial', 'ledger-daily-20261102T120000Z.db.partial'];
  const untouched = ['ledger-v1-before-v2-20261101T000000Z.db.partial', 'other.db.partial', 'ledger-daily-2026.db.partial', 'ledger-daily-20261101T000000Z.db.partial.old'];

  it('are deleted when a backup is made; other .partial names are not', () => {
    const store = fullStore();
    for (const n of [...partials, ...untouched]) put(n);
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([...untouched, dailyName(NOW)].sort());
  });

  it('are not deleted by a call that is not due', () => {
    const store = fullStore();
    put(dailyName(NOW - 3_600_000));
    for (const n of [...partials, ...untouched]) put(n);
    expect(store.backUpDaily(NOW)).toBe('not-due');
    expect(listing()).toEqual([...partials, ...untouched, dailyName(NOW - 3_600_000)].sort());
  });

  it('include one of the very name the call uses: it is deleted, and the backup is made', () => {
    const store = fullStore();
    put(`${dailyName(NOW)}.partial`, 'cut short');
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([dailyName(NOW)]);
  });
});

describe('when something is in the way', () => {
  it('refuses a name already taken (a directory named as the .partial of the call) and deletes nothing of another\'s', () => {
    const store = fullStore();
    const partial = `${BACKUPS()}/${dailyName(NOW)}.partial`;
    mkdirSync(partial, { recursive: true });
    writeFileSync(`${partial}/keep.txt`, 'mine');
    expect(() => store.backUpDaily(NOW)).toThrow(new Error(FAILED));
    expect(existsSync(`${partial}/keep.txt`)).toBe(true);
    expect(listing()).toEqual([`${dailyName(NOW)}.partial`]);
    expect(existsSync(`${BACKUPS()}/${dailyName(NOW)}`)).toBe(false);
  });

  it('throws the fixed phrase when the folder can\'t be listed (ledger-backups is a plain file)', () => {
    const store = fullStore();
    writeFileSync(BACKUPS(), 'not a folder');
    expect(() => store.backUpDaily(NOW)).toThrow(new Error(FAILED));
    expect(() => store.backUpDaily(NOW)).toThrow(FAILED);
  });

  it('leaves the ledger unchanged and working after a failed call, and makes the backup once the obstacle is gone (a directory)', () => {
    const store = fullStore();
    const fills = store.fillCount();
    const conflicts = store.conflictCount();
    const records = store.recordCount();
    const obstacle = `${BACKUPS()}/${dailyName(NOW)}.partial`;
    mkdirSync(obstacle, { recursive: true });
    expect(() => store.backUpDaily(NOW)).toThrow(FAILED);
    expect([store.fillCount(), store.conflictCount(), store.recordCount()]).toEqual([fills, conflicts, records]);
    expect(store.quickCheck()).toBe(true);
    expect(store.addFill(fill('t-after'))).toBe('added');
    expect(store.addRecord(rec({ kind: 'credit', key: 'cr-1', raw: '{"id":"cr-1"}' }))).toBe('added');
    rmSync(obstacle, { recursive: true });
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([dailyName(NOW)]);
    const copy = new DatabaseSync(`${BACKUPS()}/${dailyName(NOW)}`, { readOnly: true });
    try {
      expect(rows(copy, 'SELECT COUNT(*) AS n FROM fills')).toEqual([{ n: fills + 1 }]);
      expect(rows(copy, 'SELECT COUNT(*) AS n FROM records')).toEqual([{ n: records + 1 }]);
    } finally {
      copy.close();
    }
  });

  it('leaves the ledger unchanged and working after a failed call, and makes the backup once the obstacle is gone (a plain file)', () => {
    const store = fullStore();
    writeFileSync(BACKUPS(), 'not a folder');
    expect(() => store.backUpDaily(NOW)).toThrow(FAILED);
    expect(store.addFill(fill('t-after'))).toBe('added');
    expect(store.addRecord(rec({ kind: 'credit', key: 'cr-1', raw: '{"id":"cr-1"}' }))).toBe('added');
    expect(store.fillCount()).toBe(3);
    rmSync(BACKUPS());
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(listing()).toEqual([dailyName(NOW)]);
  });

  it('keeps a daily-named entry that can\'t be read as a backup (a directory): made-kept, and the held backup beyond it still goes', () => {
    const store = fullStore();
    const stuck = dailyName(NOW - 10 * DAY);
    mkdirSync(`${BACKUPS()}/${stuck}`, { recursive: true });
    writeFileSync(`${BACKUPS()}/${stuck}/inside.txt`, 'x');
    const newer = [dailyName(NOW - 5 * DAY), dailyName(NOW - 4 * DAY)];
    for (const n of newer) putHeld(n);
    putHeld(dailyName(NOW - 11 * DAY)); // older still, and held: it goes, the stuck one before it stays
    expect(store.backUpDaily(NOW)).toBe('made-kept'); // a directory can't be read as a backup, so it is kept
    // the new one and the 2 newest others are kept; the stuck directory is beyond them, but is kept
    expect(listing()).toEqual([stuck, dailyName(NOW), ...newer].sort());
    expect(existsSync(`${BACKUPS()}/${stuck}/inside.txt`)).toBe(true);
  });
});

describe('a bad time', () => {
  it.each([
    ['NaN', Number.NaN],
    ['-1', -1],
    ['1.5', 1.5],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a string', '1800000000000'],
    ['undefined', undefined],
  ] as const)('%s throws "a request could not be read" and creates no folder', (_label, bad) => {
    const store = fullStore();
    expect(() => store.backUpDaily(bad as unknown as number)).toThrow(new Error('a request could not be read'));
    expect(existsSync(BACKUPS())).toBe(false);
  });
});

describe('the last time a name can carry', () => {
  const LAST = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

  it('is made exactly at the last millisecond of year 9999, named ledger-daily-99991231T235959Z.db', () => {
    const store = fullStore();
    expect(store.backUpDaily(LAST)).toBe('made');
    expect(listing()).toEqual(['ledger-daily-99991231T235959Z.db']);
  });

  it('throws "a request could not be read" one millisecond later, and creates no folder', () => {
    const store = fullStore();
    expect(() => store.backUpDaily(LAST + 1)).toThrow(new Error('a request could not be read'));
    expect(existsSync(BACKUPS())).toBe(false);
  });
});

describe('the live file', () => {
  it('stays in WAL mode and takes writes after a backup', () => {
    const store = fullStore();
    expect(store.backUpDaily(NOW)).toBe('made');
    expect(store.pragmas()).toEqual({ journalMode: 'wal', synchronous: 2 });
    const live = new DatabaseSync(tmp.file('sub', 'ledger.db'), { readOnly: true });
    try {
      expect(rows(live, 'PRAGMA journal_mode')).toEqual([{ journal_mode: 'wal' }]);
    } finally {
      live.close();
    }
    expect(store.addFill(fill('t-after'))).toBe('added');
    expect(store.addRecord(rec({ kind: 'credit', key: 'cr-1', raw: '{"id":"cr-1"}' }))).toBe('added');
    expect(store.fillCount()).toBe(3);
    expect(store.quickCheck()).toBe(true);
  });
});
