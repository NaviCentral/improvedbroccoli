/**
 * The ledger store's tests (docs/ledger.md): schema and pragmas, environment and version refusals, damaged files, added / repeat /
 * extra / conflict, the append-only triggers (REPLACE included), malformed input, and the round trip of every field. Synthetic data only.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrivateFill } from '../live/private-messages';
import { useTempDir } from '../test-support/temp-dir';
import { LedgerStore } from './ledger-store';
import type { LedgerEnvironment, LedgerFillInput } from './types';

const tmp = useTempDir('improvedbroccoli-ledger-');
const opened: LedgerStore[] = [];

function open(environment: LedgerEnvironment = 'production', name = 'ledger.db'): LedgerStore {
  const store = LedgerStore.open(tmp.file('sub', name), environment);
  opened.push(store);
  return store;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (opened.length > 0) opened.pop()?.close();
});

/** The store's own connection (private), to read back what was set on it. */
function connectionOf(store: LedgerStore): DatabaseSync {
  return (store as unknown as { db: DatabaseSync }).db;
}

function required(over: Partial<PrivateFill> = {}): PrivateFill {
  return {
    tradeId: 'trade-1',
    orderId: 'order-1',
    ticker: 'KXTEST-26JAN01-A',
    isTaker: true,
    outcomeSide: 'yes',
    yesPrice: 4_200,
    count: 150,
    fee: 12_345,
    tsMs: 1_800_000_000_250,
    ...over,
  };
}

function full(over: Partial<PrivateFill> = {}): PrivateFill {
  return required({
    clientOrderId: 'client-1',
    bookSide: 'bid',
    purchasedSide: 'yes',
    action: 'buy',
    postPosition: -250,
    subaccount: 3,
    exchangeIndex: 77,
    ...over,
  });
}

function input(fill: PrivateFill, over: Partial<LedgerFillInput> = {}): LedgerFillInput {
  return { source: 'feed', receivedAtMs: 1_800_000_000_900, fill, raw: '{"type":"fill"}', ...over };
}

function rawDb(): DatabaseSync {
  return new DatabaseSync(tmp.file('sub', 'ledger.db'));
}

describe('opening', () => {
  it('makes the folder, the schema, the pragmas and the meta of a new file', () => {
    const store = open('production');
    expect(store.pragmas()).toEqual({ journalMode: 'wal', synchronous: 2 });
    expect(store.schemaVersion()).toBe(5);
    expect(store.fillCount()).toBe(0);
    expect(store.conflictCount()).toBe(0);
    expect(store.quickCheck()).toBe(true);
    const db = rawDb();
    try {
      const meta = db.prepare('SELECT key, value FROM meta ORDER BY key').all() as Array<{ key: string; value: string }>;
      expect(meta.map((m) => [m.key, m.value])).toEqual([
        ['environment', 'production'],
        ['schema_version', '5'],
      ]);
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name)).toEqual(['audit_log', 'fill_conflicts', 'fills', 'meta', 'order_events', 'records']);
      const cols = (db.prepare("SELECT name FROM pragma_table_info('fills')").all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toEqual([
        'trade_id', 'environment', 'subaccount', 'order_id', 'client_order_id', 'ticker', 'is_taker', 'outcome_side', 'book_side',
        'purchased_side', 'action', 'yes_price', 'count', 'fee', 'post_position', 'ts_ms', 'exchange_index', 'source', 'received_at_ms', 'raw',
      ]);
      const conflictCols = (db.prepare("SELECT name FROM pragma_table_info('fill_conflicts')").all() as Array<{ name: string }>).map((c) => c.name);
      expect(conflictCols[0]).toBe('id');
      expect(conflictCols.slice(-2)).toEqual(['differs', 'facts']);
    } finally {
      db.close();
    }
  });

  it('keeps the rows when the file is reopened', () => {
    const a = open();
    expect(a.addFill(input(full()))).toBe('added');
    a.close();
    const b = open();
    expect(b.fillCount()).toBe(1);
    expect(b.getFill('trade-1')?.fill).toEqual(full());
    expect(b.addFill(input(full()))).toBe('repeat');
    expect(b.pragmas().synchronous).toBe(2);
  });

  it('refuses a file recorded as demo, and can then be opened once it says production', () => {
    open().close();
    const db = rawDb();
    db.exec("UPDATE meta SET value = 'demo' WHERE key = 'environment'");
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file belongs to the other environment');
    const fixed = rawDb();
    fixed.exec("UPDATE meta SET value = 'production' WHERE key = 'environment'");
    fixed.close();
    expect(open().schemaVersion()).toBe(5);
  });

  it('refuses a file with a newer schema', () => {
    open().close();
    const db = rawDb();
    db.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file is newer than this improvedbroccoli');
  });

  it('refuses a file that has tables but no meta', () => {
    const store = open();
    store.close();
    const db = rawDb();
    db.exec('DROP TABLE meta');
    db.close();
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be read');
  });

  it('refuses an environment it does not know (demo included), before touching any file', () => {
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'demo' as unknown as LedgerEnvironment)).toThrow('the ledger environment is not known');
    expect(existsSync(tmp.file('sub', 'ledger.db'))).toBe(false);
    expect(() => LedgerStore.open(tmp.file('sub', 'x.db'), 'staging' as LedgerEnvironment)).toThrow('the ledger environment is not known');
  });

  it('makes the schema in an existing file of 0 bytes', () => {
    mkdirSync(tmp.file('sub'), { recursive: true });
    writeFileSync(tmp.file('sub', 'ledger.db'), '');
    const store = open();
    expect(store.schemaVersion()).toBe(5);
    expect(store.addFill(input(full()))).toBe('added');
  });

  const junkMeta: Array<[string, string]> = [
    ['an environment of junk', "UPDATE meta SET value = 'junk' WHERE key = 'environment'"],
    ['no environment row', "DELETE FROM meta WHERE key = 'environment'"],
    ['a schema_version of 0', "UPDATE meta SET value = '0' WHERE key = 'schema_version'"],
    ['a schema_version of abc', "UPDATE meta SET value = 'abc' WHERE key = 'schema_version'"],
    ['no schema_version row', "DELETE FROM meta WHERE key = 'schema_version'"],
  ];
  for (const [name, sql] of junkMeta) {
    it(`refuses a file with ${name}`, () => {
      open().close();
      const db = rawDb();
      db.exec(sql);
      db.close();
      expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be read');
    });
  }

  for (const table of ['fills', 'fill_conflicts']) {
    it(`refuses a file whose ${table} table is missing`, () => {
      open().close();
      const db = rawDb();
      db.exec(`DROP TABLE ${table}`);
      db.close();
      expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be read');
    });
  }

  it('makes the triggers a file lacks when it is opened (a file from an earlier build), and they then work', () => {
    open().close();
    const db = rawDb();
    const triggerNames = (): string[] =>
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
    const all = triggerNames();
    expect(all).toHaveLength(17);
    for (const name of all) db.exec(`DROP TRIGGER ${name}`);
    expect(triggerNames()).toEqual([]);
    const store = open();
    expect(triggerNames()).toEqual(all);
    store.addFill(input(full()));
    expect(() => db.exec("UPDATE fills SET fee = 0 WHERE trade_id = 'trade-1'")).toThrow('the ledger is append-only');
    expect(() => db.exec('INSERT OR REPLACE INTO fills SELECT * FROM fills')).toThrow('the ledger is append-only');
    db.close();
  });

  it('makes only the missing trigger, and leaves a complete file as it is', () => {
    open().close();
    const db = rawDb();
    db.exec('DROP TRIGGER fills_no_replace');
    db.close();
    open().close();
    const again = rawDb();
    try {
      const n = again.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'").get() as { n: number };
      expect(n.n).toBe(17);
    } finally {
      again.close();
    }
  });

  it('has trade_id as a NOT NULL primary key on fills and NOT NULL on fill_conflicts', () => {
    open().close();
    const db = rawDb();
    try {
      for (const table of ['fills', 'fill_conflicts']) {
        const col = db.prepare(`SELECT "notnull" AS nn, pk FROM pragma_table_info('${table}') WHERE name = 'trade_id'`).get() as { nn: number; pk: number };
        expect(col.nn).toBe(1);
        expect(col.pk).toBe(table === 'fills' ? 1 : 0);
      }
    } finally {
      db.close();
    }
  });
});

describe('addFill', () => {
  it('adds a new fill, with the store environment', () => {
    const store = open('production');
    expect(store.addFill(input(full(), { source: 'rest' }))).toBe('added');
    expect(store.fillCount()).toBe(1);
    expect(store.conflictCount()).toBe(0);
    expect(store.getFill('trade-1')?.environment).toBe('production');
  });

  it('calls the same fill again a repeat and writes nothing', () => {
    const store = open();
    store.addFill(input(full()));
    expect(store.addFill(input(full()))).toBe('repeat');
    expect(store.fillCount()).toBe(1);
    expect(store.conflictCount()).toBe(0);
  });

  it('calls a REST copy with a different raw, source, receipt time and milliseconds (same second) a repeat, and keeps the first row', () => {
    const store = open();
    store.addFill(input(full()));
    const rest = input(full({ tsMs: 1_800_000_000_999 }), { source: 'rest', receivedAtMs: 1_900_000_000_000, raw: '{"fills":[{}]}' });
    expect(store.addFill(rest)).toBe('repeat');
    expect(store.conflictCount()).toBe(0);
    const kept = store.getFill('trade-1');
    expect(kept?.source).toBe('feed');
    expect(kept?.receivedAtMs).toBe(1_800_000_000_900);
    expect(kept?.raw).toBe('{"type":"fill"}');
    expect(kept?.fill.tsMs).toBe(1_800_000_000_250);
  });

  const requiredChanges: Array<[string, Partial<PrivateFill>]> = [
    ['orderId', { orderId: 'order-2' }],
    ['ticker', { ticker: 'KXTEST-26JAN01-B' }],
    ['isTaker', { isTaker: false }],
    ['outcomeSide', { outcomeSide: 'no' }],
    ['yesPrice', { yesPrice: 4_201 }],
    ['count', { count: 151 }],
    ['fee', { fee: 12_346 }],
    ['tsMs', { tsMs: 1_800_000_001_250 }],
  ];
  for (const [name, change] of requiredChanges) {
    it(`calls a different ${name} a conflict, keeping the first row`, () => {
      const store = open();
      store.addFill(input(full()));
      expect(store.addFill(input(full(change), { source: 'rest' }))).toBe('conflict');
      expect(store.fillCount()).toBe(1);
      expect(store.conflictCount()).toBe(1);
      expect(store.getFill('trade-1')?.fill).toEqual(full());
      const db = rawDb();
      try {
        const row = db.prepare('SELECT differs, source FROM fill_conflicts').get() as { differs: string; source: string };
        expect(row).toEqual({ differs: name, source: 'rest' });
      } finally {
        db.close();
      }
    });
  }

  const optionalChanges: Array<[string, Partial<PrivateFill>]> = [
    ['clientOrderId', { clientOrderId: 'client-2' }],
    ['bookSide', { bookSide: 'ask' }],
    ['purchasedSide', { purchasedSide: 'no' }],
    ['action', { action: 'sell' }],
    ['postPosition', { postPosition: 5 }],
    ['subaccount', { subaccount: 4 }],
    ['exchangeIndex', { exchangeIndex: 78 }],
  ];
  for (const [name, change] of optionalChanges) {
    it(`compares ${name} when both copies have it, ignores it when the new copy lacks it, and keeps a copy that adds it`, () => {
      const store = open();
      store.addFill(input(full()));
      expect(store.addFill(input(full(change)))).toBe('conflict');
      // the kept copy has it, the new one does not: nothing to keep
      expect(store.addFill(input(full({ [name]: undefined } as Partial<PrivateFill>), { source: 'rest' }))).toBe('repeat');
      expect(store.conflictCount()).toBe(1);

      const other = open('production', 'other.db');
      other.addFill(input(required()));
      // the kept copy lacks it, the new one has it: kept beside it as an extra
      expect(other.addFill(input(required(change), { source: 'rest', raw: '{"rest":1}' }))).toBe('extra');
      expect(other.conflictCount()).toBe(0);
      expect(other.fillCount()).toBe(1);
      expect(other.getFill('trade-1')?.fill).toEqual(required());
      // the same extra copy again is a repeat, from any source
      expect(other.addFill(input(required(change)))).toBe('repeat');
      expect(other.addFill(input(required({ ...change, tsMs: 1_800_000_000_999 }), { source: 'rest' }))).toBe('repeat');
      // the kept copy as it is stays a repeat
      expect(other.addFill(input(required()))).toBe('repeat');
      const db = new DatabaseSync(tmp.file('sub', 'other.db'));
      try {
        const rows = db.prepare('SELECT differs, source, raw FROM fill_conflicts').all() as Array<{ differs: string; source: string; raw: string }>;
        expect(rows).toEqual([{ differs: `adds:${name}`, source: 'rest', raw: '{"rest":1}' }]);
      } finally {
        db.close();
      }
    });
  }

  it('names every added fact, in the fixed order', () => {
    const store = open();
    store.addFill(input(required()));
    expect(store.addFill(input(full(), { source: 'rest' }))).toBe('extra');
    const db = rawDb();
    try {
      const row = db.prepare('SELECT differs FROM fill_conflicts').get() as { differs: string };
      expect(row.differs).toBe('adds:clientOrderId,bookSide,purchasedSide,action,postPosition,subaccount,exchangeIndex');
    } finally {
      db.close();
    }
  });

  it('keeps a REST copy that carries the subaccount the feed copy lacked, and counts it as no conflict', () => {
    const store = open();
    store.addFill(input(full({ subaccount: undefined })));
    expect(store.addFill(input(full(), { source: 'rest' }))).toBe('extra');
    expect(store.conflictCount()).toBe(0);
    expect(store.getFill('trade-1')?.fill.subaccount).toBeUndefined();
  });

  it('calls a copy that both differs and adds a conflict, naming only what differs', () => {
    const store = open();
    store.addFill(input(required()));
    expect(store.addFill(input(full({ fee: 1 })))).toBe('conflict');
    expect(store.conflictCount()).toBe(1);
    const db = rawDb();
    try {
      const row = db.prepare('SELECT differs, subaccount, book_side, fee FROM fill_conflicts').get() as Record<string, unknown>;
      expect(row).toEqual({ differs: 'fee', subaccount: 3, book_side: 'bid', fee: 1 });
    } finally {
      db.close();
    }
  });

  it('counts only conflicts, not extras', () => {
    const store = open();
    store.addFill(input(required()));
    expect(store.addFill(input(required({ subaccount: 3 })))).toBe('extra');
    expect(store.addFill(input(required({ exchangeIndex: 5 })))).toBe('extra');
    expect(store.conflictCount()).toBe(0);
    expect(store.addFill(input(required({ fee: 9 })))).toBe('conflict');
    expect(store.conflictCount()).toBe(1);
    const db = rawDb();
    try {
      const n = db.prepare('SELECT COUNT(*) AS n FROM fill_conflicts').get() as { n: number };
      expect(n.n).toBe(3);
    } finally {
      db.close();
    }
  });

  it('names every differing fact, in a fixed order', () => {
    const store = open();
    store.addFill(input(full()));
    store.addFill(input(full({ subaccount: 9, fee: 1, orderId: 'o9', bookSide: 'ask' })));
    const db = rawDb();
    try {
      const row = db.prepare('SELECT differs FROM fill_conflicts').get() as { differs: string };
      expect(row.differs).toBe('orderId,fee,bookSide,subaccount');
    } finally {
      db.close();
    }
  });

  it('calls the same conflict again a repeat, and keeps a second different conflict too', () => {
    const store = open();
    store.addFill(input(full()));
    expect(store.addFill(input(full({ fee: 1 })))).toBe('conflict');
    expect(store.addFill(input(full({ fee: 1 }), { source: 'rest', raw: 'other', receivedAtMs: 5 }))).toBe('repeat');
    expect(store.addFill(input(full({ fee: 1, tsMs: 1_800_000_000_700 })))).toBe('repeat');
    expect(store.conflictCount()).toBe(1);
    expect(store.addFill(input(full({ fee: 2 })))).toBe('conflict');
    expect(store.conflictCount()).toBe(2);
    expect(store.fillCount()).toBe(1);
    const db = rawDb();
    try {
      const rows = db.prepare('SELECT facts FROM fill_conflicts ORDER BY id').all() as Array<{ facts: string }>;
      expect(rows).toHaveLength(2);
      expect(rows[0]?.facts).not.toBe(rows[1]?.facts);
    } finally {
      db.close();
    }
  });

  it('never changes the first row after a conflict', () => {
    const store = open();
    store.addFill(input(full()));
    const before = store.getFill('trade-1');
    store.addFill(input(full({ yesPrice: 1, count: 1 }), { source: 'rest', raw: 'x', receivedAtMs: 1 }));
    expect(store.getFill('trade-1')).toEqual(before);
  });

  it('stores integers as integers', () => {
    const store = open();
    store.addFill(input(full()));
    const db = rawDb();
    try {
      const row = db
        .prepare('SELECT typeof(yes_price) a, typeof(count) b, typeof(fee) c, typeof(ts_ms) d, typeof(post_position) e, typeof(received_at_ms) f, typeof(is_taker) g FROM fills')
        .get() as Record<string, string>;
      expect(Object.values(row)).toEqual(Array(7).fill('integer'));
    } finally {
      db.close();
    }
  });
});

describe('append-only', () => {
  it('aborts UPDATE and DELETE on fills and on fill_conflicts', () => {
    const store = open();
    store.addFill(input(full()));
    store.addFill(input(full({ fee: 1 })));
    const db = rawDb();
    try {
      for (const sql of [
        "UPDATE fills SET fee = 0 WHERE trade_id = 'trade-1'",
        'DELETE FROM fills',
        'UPDATE fill_conflicts SET fee = 0',
        'DELETE FROM fill_conflicts',
      ]) {
        expect(() => db.exec(sql), sql).toThrow('the ledger is append-only');
      }
    } finally {
      db.close();
    }
    expect(store.fillCount()).toBe(1);
    expect(store.conflictCount()).toBe(1);
    expect(store.getFill('trade-1')?.fill).toEqual(full());
  });

  const COLS =
    'trade_id, environment, subaccount, order_id, client_order_id, ticker, is_taker, outcome_side, book_side, purchased_side, action, yes_price, count, fee, post_position, ts_ms, exchange_index, source, received_at_ms, raw';

  it('refuses INSERT OR REPLACE over a stored fill, and leaves the fill as it was', () => {
    const store = open();
    store.addFill(input(full()));
    const db = rawDb();
    try {
      expect(() => db.exec('INSERT OR REPLACE INTO fills SELECT * FROM fills')).toThrow('the ledger is append-only');
      expect(() => db.exec('REPLACE INTO fills SELECT * FROM fills')).toThrow('the ledger is append-only');
      expect(() => db.exec('INSERT OR IGNORE INTO fills SELECT * FROM fills')).toThrow('the ledger is append-only');
      expect(() =>
        db.exec(`INSERT OR REPLACE INTO fills (${COLS}) SELECT trade_id, environment, subaccount, order_id, client_order_id, ticker, is_taker, outcome_side, book_side, purchased_side, action, yes_price, count, 0, post_position, ts_ms, exchange_index, source, received_at_ms, raw FROM fills`),
      ).toThrow('the ledger is append-only');
    } finally {
      db.close();
    }
    expect(store.fillCount()).toBe(1);
    expect(store.getFill('trade-1')?.fill).toEqual(full());
  });

  it('keeps every conflict row when INSERT OR REPLACE tries to repeat one, without an error', () => {
    const store = open();
    store.addFill(input(full()));
    store.addFill(input(full({ fee: 1 })));
    store.addFill(input(full({ fee: 2 })));
    const db = rawDb();
    try {
      db.exec(`INSERT OR REPLACE INTO fill_conflicts (${COLS}, differs, facts) SELECT ${COLS}, differs, facts FROM fill_conflicts`);
      const n = db.prepare('SELECT COUNT(*) AS n, MIN(id) AS lo, MAX(id) AS hi FROM fill_conflicts').get() as { n: number; lo: number; hi: number };
      expect(n).toEqual({ n: 2, lo: 1, hi: 2 });
    } finally {
      db.close();
    }
    expect(store.conflictCount()).toBe(2);
  });

  it('still reports a repeated conflict as a repeat, and writes nothing', () => {
    const store = open();
    store.addFill(input(full()));
    expect(store.addFill(input(full({ fee: 1 })))).toBe('conflict');
    expect(store.addFill(input(full({ fee: 1 })))).toBe('repeat');
    expect(store.addFill(input(full({ fee: 1 })))).toBe('repeat');
    expect(store.conflictCount()).toBe(1);
  });
});

describe('malformed input', () => {
  const good = (): Record<string, unknown> => ({ ...full() });
  const without = (key: string): Record<string, unknown> => {
    const f = good();
    delete f[key];
    return f;
  };
  const cases: Array<[string, unknown]> = [
    ['input not an object', null],
    ['fill not an object', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: 'x' }],
    ['fill null', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: null }],
    ['fill missing', { source: 'feed', receivedAtMs: 1, raw: '{}' }],
    ['fill an array', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: [] }],
    ['count unsafe', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), count: 2 ** 53 } }],
    ['fee unsafe', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), fee: 2 ** 53 } }],
    ['tsMs unsafe', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), tsMs: 2 ** 53 } }],
    ['postPosition unsafe', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), postPosition: 2 ** 53 } }],
    ['unknown source', { source: 'ws', receivedAtMs: 1, raw: '{}', fill: good() }],
    ['receivedAtMs a float', { source: 'feed', receivedAtMs: 1.5, raw: '{}', fill: good() }],
    ['receivedAtMs a string', { source: 'feed', receivedAtMs: '1', raw: '{}', fill: good() }],
    ['receivedAtMs unsafe', { source: 'feed', receivedAtMs: 2 ** 60, raw: '{}', fill: good() }],
    ['raw not a string', { source: 'feed', receivedAtMs: 1, raw: 5, fill: good() }],
    ['raw too long', { source: 'feed', receivedAtMs: 1, raw: 'x'.repeat(65_537), fill: good() }],
    ['raw empty', { source: 'feed', receivedAtMs: 1, raw: '', fill: good() }],
    ...['tradeId', 'orderId', 'ticker', 'clientOrderId', 'action'].map((k): [string, unknown] => [
      `${k} over 200 characters`,
      { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), [k]: 'x'.repeat(201) } },
    ]),
    ['orderId empty', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), orderId: '' } }],
    ['action empty', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), action: '' } }],
    ...['tradeId', 'orderId', 'ticker', 'isTaker', 'outcomeSide', 'yesPrice', 'count', 'fee', 'tsMs'].map((k): [string, unknown] => [
      `${k} missing`,
      { source: 'feed', receivedAtMs: 1, raw: '{}', fill: without(k) },
    ]),
    ['tradeId empty', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), tradeId: '' } }],
    ['ticker not a string', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), ticker: 5 } }],
    ['isTaker a number', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), isTaker: 1 } }],
    ['outcomeSide unknown', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), outcomeSide: 'maybe' } }],
    ['yesPrice a float', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), yesPrice: 4200.5 } }],
    ['yesPrice negative', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), yesPrice: -1 } }],
    ['yesPrice over 10000', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), yesPrice: 10_001 } }],
    ['count zero', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), count: 0 } }],
    ['count negative', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), count: -5 } }],
    ['fee negative', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), fee: -1 } }],
    ['fee NaN', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), fee: Number.NaN } }],
    ['tsMs a string', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), tsMs: '1' } }],
    ['clientOrderId a number', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), clientOrderId: 5 } }],
    ['clientOrderId null', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), clientOrderId: null } }],
    ['bookSide unknown', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), bookSide: 'mid' } }],
    ['purchasedSide unknown', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), purchasedSide: 'x' } }],
    ['action a number', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), action: 1 } }],
    ['postPosition a float', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), postPosition: 1.5 } }],
    ['subaccount a string', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), subaccount: '3' } }],
    ['exchangeIndex a float', { source: 'feed', receivedAtMs: 1, raw: '{}', fill: { ...good(), exchangeIndex: 0.5 } }],
  ];
  for (const [name, bad] of cases) {
    it(`throws and writes nothing: ${name}`, () => {
      const store = open();
      expect(() => store.addFill(bad as LedgerFillInput)).toThrow('a fill could not be read');
      expect(store.fillCount()).toBe(0);
      expect(store.conflictCount()).toBe(0);
    });
  }

  it('writes nothing for a malformed copy of a stored fill', () => {
    const store = open();
    store.addFill(input(full()));
    expect(() => store.addFill(input(full({ fee: -1 })))).toThrow('a fill could not be read');
    expect(store.conflictCount()).toBe(0);
    expect(store.fillCount()).toBe(1);
  });

  it('accepts the edges: price 0 and 10000, count 1, fee 0, raw of 65536 characters', () => {
    const store = open();
    expect(store.addFill(input(required({ tradeId: 'a', yesPrice: 0, count: 1, fee: 0 }), { raw: 'x'.repeat(65_536) }))).toBe('added');
    expect(store.addFill(input(required({ tradeId: 'b', yesPrice: 10_000 })))).toBe('added');
    expect(store.fillCount()).toBe(2);
  });

  it('accepts strings of exactly 200 characters and a raw of 1 character', () => {
    const store = open();
    const s = 'x'.repeat(200);
    expect(store.addFill(input(required({ tradeId: s, orderId: s, ticker: s, clientOrderId: s, action: s }), { raw: '{' }))).toBe('added');
    expect(store.getFill(s)?.fill.action).toBe(s);
  });
});

describe('reading back', () => {
  it('round-trips every field, optional ones included', () => {
    const store = open('production');
    const fill = full();
    store.addFill(input(fill, { source: 'rest', receivedAtMs: 1_800_000_005_000, raw: '{"a":"é\\u0000 ☃"}' }));
    expect(store.getFill('trade-1')).toEqual({
      environment: 'production',
      source: 'rest',
      receivedAtMs: 1_800_000_005_000,
      fill,
      raw: '{"a":"é\\u0000 ☃"}',
    });
  });

  it('leaves out the optional fields that were not sent', () => {
    const store = open();
    store.addFill(input(required()));
    const stored = store.getFill('trade-1');
    expect(stored?.fill).toEqual(required());
    expect(Object.keys(stored?.fill ?? {}).sort()).toEqual(Object.keys(required()).sort());
  });

  it('round-trips a negative post position and a taker or maker flag', () => {
    const store = open();
    store.addFill(input(full({ tradeId: 'm', isTaker: false, postPosition: -100_000 })));
    expect(store.getFill('m')?.fill.isTaker).toBe(false);
    expect(store.getFill('m')?.fill.postPosition).toBe(-100_000);
  });

  it('returns undefined for an unknown trade', () => {
    expect(open().getFill('nope')).toBeUndefined();
  });

  it('counts fills and conflicts', () => {
    const store = open();
    store.addFill(input(full({ tradeId: 't1' })));
    store.addFill(input(full({ tradeId: 't2' })));
    store.addFill(input(full({ tradeId: 't2', count: 5 })));
    store.addFill(input(full({ tradeId: 't2', count: 6 })));
    store.addFill(input(full({ tradeId: 't1' })));
    expect(store.fillCount()).toBe(2);
    expect(store.conflictCount()).toBe(2);
  });

  it('passes quick_check', () => {
    const store = open();
    store.addFill(input(full()));
    expect(store.quickCheck()).toBe(true);
  });

  it('reports what SQLite says from quick_check: anything but a single ok is false', () => {
    const store = open();
    const db = connectionOf(store);
    const real = db.prepare.bind(db);
    let answer: Array<{ quick_check: string }> = [];
    let asked = 0;
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql === 'PRAGMA quick_check') {
        asked += 1;
        return { all: () => answer };
      }
      return real(sql);
    }) as never);
    for (const rows of [
      [{ quick_check: '*** in database main ***\nPage 3: btree page is bad' }],
      [],
      [{ quick_check: 'ok' }, { quick_check: 'Page 4: bad' }],
      [{ quick_check: 'Page 4: bad' }, { quick_check: 'ok' }],
    ]) {
      answer = rows;
      expect(store.quickCheck(), JSON.stringify(rows)).toBe(false);
    }
    answer = [{ quick_check: 'ok' }];
    expect(store.quickCheck()).toBe(true);
    expect(asked).toBe(5);
  });

  it('reports the journal mode and synchronous level the connection really has', () => {
    const store = open();
    expect(store.pragmas()).toEqual({ journalMode: 'wal', synchronous: 2 });
    connectionOf(store).exec('PRAGMA synchronous = OFF');
    expect(store.pragmas().synchronous).toBe(0);
    connectionOf(store).exec('PRAGMA synchronous = NORMAL');
    expect(store.pragmas().synchronous).toBe(1);
    connectionOf(store).exec('PRAGMA wal_checkpoint(TRUNCATE)');
    connectionOf(store).exec('PRAGMA journal_mode = DELETE');
    expect(store.pragmas().journalMode).toBe('delete');
  });

  for (const name of ['subaccount', 'postPosition'] as const) {
    it(`reads a ${name} of 0 back as 0, not as not sent`, () => {
      const store = open();
      const fill = full({ [name]: 0 });
      expect(store.addFill(input(fill))).toBe('added');
      expect(store.getFill('trade-1')?.fill).toHaveProperty(name, 0);
      expect(store.getFill('trade-1')?.fill).toEqual(fill);
      const db = rawDb();
      try {
        const col = name === 'subaccount' ? 'subaccount' : 'post_position';
        const row = db.prepare(`SELECT ${col} AS v FROM fills`).get() as { v: number | null };
        expect(row.v).toBe(0);
      } finally {
        db.close();
      }
    });

    it(`tells a ${name} of 0 from one not sent, in both directions, when a copy comes again`, () => {
      const kept = open();
      kept.addFill(input(full({ [name]: 0 })));
      expect(kept.addFill(input(full({ [name]: 0 })))).toBe('repeat');
      expect(kept.addFill(input(full({ [name]: 3 })))).toBe('conflict');
      expect(kept.addFill(input(full({ [name]: undefined } as Partial<PrivateFill>)))).toBe('repeat');

      const three = open('production', 'three.db');
      three.addFill(input(full({ [name]: 3 })));
      expect(three.addFill(input(full({ [name]: 0 })))).toBe('conflict');

      const lacking = open('production', 'lacking.db');
      lacking.addFill(input(full({ [name]: undefined } as Partial<PrivateFill>)));
      expect(lacking.addFill(input(full({ [name]: 0 })))).toBe('extra');
      expect(lacking.conflictCount()).toBe(0);
      const db = new DatabaseSync(tmp.file('sub', 'lacking.db'));
      try {
        const row = db.prepare('SELECT differs FROM fill_conflicts').get() as { differs: string };
        expect(row.differs).toBe(`adds:${name}`);
      } finally {
        db.close();
      }
    });
  }

  it('keeps a long raw text whole', () => {
    const store = open();
    const raw = `{"x":"${'y'.repeat(5_000)}"}`;
    store.addFill(input(full(), { raw }));
    expect(store.getFill('trade-1')?.raw).toBe(raw);
    store.addFill(input(full({ fee: 1 }), { raw }));
    const db = rawDb();
    try {
      const row = db.prepare('SELECT length(raw) AS n FROM fill_conflicts').get() as { n: number };
      expect(row.n).toBe(raw.length);
    } finally {
      db.close();
    }
  });
});

describe('conflicts that differ in one fact only are each kept', () => {
  const kinds: Array<[string, (n: number) => Partial<PrivateFill>]> = [
    ['orderId', (n) => ({ orderId: `order-x${n}` })],
    ['ticker', (n) => ({ ticker: `KXTEST-26JAN01-X${n}` })],
    ['yesPrice', (n) => ({ yesPrice: 4_200 + n })],
    ['count', (n) => ({ count: 150 + n })],
    ['fee', (n) => ({ fee: 12_345 + n })],
    ['tsMs (a second apart)', (n) => ({ tsMs: 1_800_000_000_250 + n * 1_000 })],
    ['clientOrderId', (n) => ({ clientOrderId: `client-x${n}` })],
    ['action', (n) => ({ action: `act${n}` })],
    ['postPosition', (n) => ({ postPosition: -250 + n })],
    ['subaccount', (n) => ({ subaccount: 3 + n })],
    ['exchangeIndex', (n) => ({ exchangeIndex: 77 + n })],
  ];
  for (const [name, change] of kinds) {
    it(`${name}: two different values are two rows, and each again is a repeat`, () => {
      const store = open();
      store.addFill(input(full()));
      expect(store.addFill(input(full(change(1))))).toBe('conflict');
      expect(store.addFill(input(full(change(2))))).toBe('conflict');
      expect(store.addFill(input(full(change(1)), { source: 'rest' }))).toBe('repeat');
      expect(store.addFill(input(full(change(2)), { source: 'rest' }))).toBe('repeat');
      expect(store.conflictCount()).toBe(2);
      expect(store.fillCount()).toBe(1);
      const db = rawDb();
      try {
        const rows = db.prepare('SELECT facts FROM fill_conflicts ORDER BY id').all() as Array<{ facts: string }>;
        expect(rows).toHaveLength(2);
        expect(rows[0]?.facts).not.toBe(rows[1]?.facts);
      } finally {
        db.close();
      }
    });
  }

  it('keeps conflicts that differ in the subaccount only, from a kept row without one (two extras)', () => {
    const store = open();
    store.addFill(input(required()));
    expect(store.addFill(input(required({ subaccount: 1 })))).toBe('extra');
    expect(store.addFill(input(required({ subaccount: 2 })))).toBe('extra');
    expect(store.addFill(input(required({ subaccount: 0 })))).toBe('extra');
    const db = rawDb();
    try {
      const n = db.prepare('SELECT COUNT(*) AS n FROM fill_conflicts').get() as { n: number };
      expect(n.n).toBe(3);
    } finally {
      db.close();
    }
  });
});

describe('a write that fails', () => {
  function failingInserts(table: 'fills' | 'fill_conflicts'): void {
    const db = rawDb();
    try {
      db.exec(`CREATE TRIGGER boom BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    } finally {
      db.close();
    }
  }
  function dropBoom(): void {
    const db = rawDb();
    try {
      db.exec('DROP TRIGGER boom');
    } finally {
      db.close();
    }
  }
  /** Another connection can take the write lock only if the store's transaction has ended. */
  function lockIsFree(): boolean {
    const db = rawDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
      return true;
    } catch {
      return false;
    } finally {
      db.close();
    }
  }

  it('throws, keeps nothing, releases the lock and leaves the store usable (a new fill)', () => {
    const store = open();
    failingInserts('fills');
    expect(() => store.addFill(input(full()))).toThrow('boom');
    expect(store.fillCount()).toBe(0);
    expect(store.getFill('trade-1')).toBeUndefined();
    expect(lockIsFree()).toBe(true);
    dropBoom();
    expect(store.addFill(input(full()))).toBe('added');
    expect(store.fillCount()).toBe(1);
  });

  it('throws, keeps nothing, releases the lock and leaves the store usable (a conflict)', () => {
    const store = open();
    store.addFill(input(full()));
    failingInserts('fill_conflicts');
    expect(() => store.addFill(input(full({ fee: 1 })))).toThrow('boom');
    expect(store.conflictCount()).toBe(0);
    expect(lockIsFree()).toBe(true);
    dropBoom();
    expect(store.addFill(input(full({ fee: 1 })))).toBe('conflict');
    expect(store.conflictCount()).toBe(1);
  });

  it('begins an immediate transaction and commits it, or rolls it back on a throw', () => {
    const store = open();
    const sqls: string[] = [];
    const real = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string): void {
      sqls.push(sql);
      real.call(this, sql);
    });
    store.addFill(input(full()));
    expect(sqls).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
    failingInserts('fill_conflicts');
    sqls.length = 0;
    expect(() => store.addFill(input(full({ fee: 1 })))).toThrow('boom');
    expect(sqls.slice(0, 1)).toEqual(['BEGIN IMMEDIATE']);
    expect(sqls).toContain('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
  });

  it('waits for another connection that holds the write lock, then throws and writes nothing', () => {
    const store = open();
    // The wait is SQLite's own busy timeout, a real sleep: shortened here so the test doesn't sit out the full 5 s. The store's own
    // value is pinned by 'sets a busy timeout of 5 seconds on the connection'.
    connectionOf(store).exec('PRAGMA busy_timeout = 100');
    const other = rawDb();
    try {
      other.exec('BEGIN IMMEDIATE');
      expect(() => store.addFill(input(full()))).toThrow(/locked|busy/i);
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
    expect(store.fillCount()).toBe(0);
    expect(store.addFill(input(full()))).toBe('added');
  }, 30_000);
});

describe('opening, set up on the connection', () => {
  it('sets a busy timeout of 5 seconds on the connection', () => {
    const store = open();
    const row = connectionOf(store).prepare('PRAGMA busy_timeout').get() as Record<string, number>;
    expect(Object.values(row)).toEqual([5000]);
  });

  it('sets synchronous FULL after the journal mode, on a new file and on an existing one', () => {
    for (const round of [1, 2]) {
      const sqls: string[] = [];
      const real = DatabaseSync.prototype.exec;
      const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string): void {
        sqls.push(sql);
        real.call(this, sql);
      });
      open();
      spy.mockRestore();
      expect(sqls, `round ${round}`).toContain('PRAGMA synchronous = FULL');
      while (opened.length > 0) opened.pop()?.close();
    }
  });

  it('refuses a file whose missing trigger cannot be made, as unreadable, not with the SQLite error', () => {
    open().close();
    const db = rawDb();
    try {
      db.exec('DROP TRIGGER fills_no_update');
      db.exec('BEGIN IMMEDIATE');
      // The store waits out SQLite's busy timeout (a real sleep) before the lock fails it: the open's own 5 s is shortened here, and
      // the store's value is pinned by 'sets a busy timeout of 5 seconds on the connection'.
      const real = DatabaseSync.prototype.exec;
      let shortened = false;
      vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string): void {
        real.call(this, sql);
        if (sql === 'PRAGMA busy_timeout = 5000') {
          real.call(this, 'PRAGMA busy_timeout = 100');
          shortened = true;
        }
      });
      expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be read');
      expect(shortened).toBe(true);
      vi.restoreAllMocks();
      db.exec('ROLLBACK');
    } finally {
      db.close();
    }
  }, 30_000);

  it('refuses a new file that another opener made for the other environment between the check and the lock', () => {
    const file = tmp.file('sub', 'ledger.db');
    const real = DatabaseSync.prototype.exec;
    let racing = false;
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string): void {
      if (sql === 'BEGIN IMMEDIATE' && !racing) {
        racing = true;
        try {
          LedgerStore.open(file, 'production').close();
          const raw = new DatabaseSync(file);
          raw.exec("UPDATE meta SET value = 'demo' WHERE key = 'environment'");
          raw.close();
        } finally {
          racing = false;
        }
      }
      real.call(this, sql);
    });
    expect(() => LedgerStore.open(file, 'production')).toThrow('the ledger file belongs to the other environment');
    spy.mockRestore();
  });
});

describe('the schema itself', () => {
  const COLS =
    'trade_id, environment, subaccount, order_id, client_order_id, ticker, is_taker, outcome_side, book_side, purchased_side, action, yes_price, count, fee, post_position, ts_ms, exchange_index, source, received_at_ms, raw';
  const row = (id: string, environment: string, source: string): string =>
    `'${id}', '${environment}', NULL, 'o', NULL, 'T', 1, 'yes', NULL, NULL, NULL, 1, 1, 1, NULL, 1, NULL, '${source}', 1, '{}'`;

  for (const [table, extraCols, extraVals] of [
    ['fills', '', ''],
    ['fill_conflicts', ', differs, facts', ", 'fee', 'f'"],
  ] as const) {
    it(`${table}: a row of an unknown environment or source is refused by the column's own check`, () => {
      open().close();
      const db = rawDb();
      try {
        const insert = (id: string, env: string, source: string): void =>
          db.exec(`INSERT INTO ${table} (${COLS}${extraCols}) VALUES (${row(id, env, source)}${extraVals})`);
        insert('ok-demo', 'demo', 'feed');
        insert('ok-prod', 'production', 'rest');
        expect(() => insert('bad-env', 'staging', 'feed')).toThrow(/CHECK constraint/);
        expect(() => insert('bad-env2', '', 'feed')).toThrow(/CHECK constraint/);
        expect(() => insert('bad-source', 'demo', 'ws')).toThrow(/CHECK constraint/);
        expect(() => insert('bad-source2', 'demo', '')).toThrow(/CHECK constraint/);
        const n = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
        expect(n.n).toBe(2);
      } finally {
        db.close();
      }
    });
  }

  it('fills: no column can be updated, not only the fee', () => {
    const store = open();
    store.addFill(input(full()));
    const db = rawDb();
    try {
      const cols = COLS.split(', ');
      expect(cols).toHaveLength(20);
      for (const col of cols) {
        expect(() => db.exec(`UPDATE fills SET ${col} = ${col}`), col).toThrow('the ledger is append-only');
      }
    } finally {
      db.close();
    }
    expect(store.getFill('trade-1')?.fill).toEqual(full());
  });

  it('fill_conflicts: no column can be updated, and a repeated (trade id, facts) is ignored, not aborted', () => {
    const store = open();
    store.addFill(input(full()));
    store.addFill(input(full({ fee: 1 })));
    const db = rawDb();
    try {
      for (const col of [...COLS.split(', '), 'differs', 'facts']) {
        expect(() => db.exec(`UPDATE fill_conflicts SET ${col} = ${col}`), col).toThrow('the ledger is append-only');
      }
      expect(() => db.exec(`INSERT INTO fill_conflicts (${COLS}, differs, facts) SELECT ${COLS}, differs, facts FROM fill_conflicts`)).not.toThrow();
      const n = db.prepare('SELECT COUNT(*) AS n FROM fill_conflicts').get() as { n: number };
      expect(n.n).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('order_events (schema version 3, kept in versions 4 and 5)', () => {
  const NEW_TRIGGERS = ['order_events_no_update', 'order_events_no_delete', 'order_events_no_replace_id', 'order_events_commit_once'];
  const insert = (order: string, kind: string, extra = ''): string =>
    `INSERT INTO order_events (order_key, environment, kind, at_ms${extra ? ', ' + extra.split('|')[0] : ''}) VALUES ('${order}', 'production', '${kind}', 1${extra ? ', ' + extra.split('|')[1] : ''})`;
  const names = (db: DatabaseSync, type: 'trigger' | 'index'): string[] =>
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = '${type}' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);
  const count = (db: DatabaseSync): number => (db.prepare('SELECT COUNT(*) AS n FROM order_events').get() as { n: number }).n;

  it('a new file has order_events, its indexes and all four new triggers', () => {
    open().close();
    const db = rawDb();
    try {
      const cols = (db.prepare("SELECT name FROM pragma_table_info('order_events')").all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toEqual([
        'id', 'order_key', 'environment', 'kind', 'at_ms', 'source', 'subaccount', 'ticker', 'event_ticker', 'book_side', 'yes_price', 'count',
        'immediate_close', 'max_cost', 'max_fee', 'local_date', 'order_id', 'code',
      ]);
      const indexes = names(db, 'index');
      for (const name of ['order_events_one_commit', 'order_events_by_key', 'order_events_by_date']) expect(indexes).toContain(name);
      const triggers = names(db, 'trigger');
      for (const name of NEW_TRIGGERS) expect(triggers).toContain(name);
      const unique = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'order_events_one_commit'").get() as { sql: string };
      expect(unique.sql).toContain('UNIQUE');
    } finally {
      db.close();
    }
  });

  const INDEX = 'order_events_by_order_id';
  const indexSql = (db: DatabaseSync): string | undefined =>
    (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(INDEX) as { sql: string } | undefined)?.sql;

  it('a new file has the index on order_id (step 7b), and the lookup by order ID uses it', () => {
    open().close();
    const db = rawDb();
    try {
      expect(names(db, 'index')).toContain(INDEX);
      expect(indexSql(db)).toMatch(/order_id/);
      const plan = db.prepare("EXPLAIN QUERY PLAN SELECT order_key FROM order_events WHERE order_id = 'K-1' ORDER BY id LIMIT 1").all() as Array<{ detail: string }>;
      expect(plan.map((p) => p.detail).join(' ')).toContain(INDEX);
    } finally {
      db.close();
    }
  });

  it('a version 4 file whose order_id index was dropped gets it back on open, keeps its rows, and the lookup works', () => {
    const store = open();
    const KEY_A = '3f2b8c1e-9d4a-4e7b-8a61-5c0d2e9f7a13';
    store.commitOrder({
      orderKey: KEY_A, source: 'improvedbroccoli', subaccount: 0, ticker: 'KXTEST-1', eventTicker: 'KXTEST', bookSide: 'bid', yesPrice: 5000, count: 100,
      immediateClose: false, maxCost: 500_000, maxFee: 17_500, localDate: '2026-11-18', atMs: Date.UTC(2026, 10, 18, 12, 0, 3),
    });
    store.addOrderStep({ orderKey: KEY_A, kind: 'accepted', atMs: Date.UTC(2026, 10, 18, 12, 0, 4), orderId: 'K-1' });
    store.close();
    const db = rawDb();
    try {
      db.exec(`DROP INDEX ${INDEX}`);
      expect(names(db, 'index')).not.toContain(INDEX);
      const again = open();
      expect(names(db, 'index')).toContain(INDEX);
      expect((db.prepare(`PRAGMA index_info('${INDEX}')`).all() as Array<{ name: string }>).map((c) => c.name)).toEqual(['order_id']);
      expect(count(db)).toBe(2);
      expect(again.orderKeyFor('K-1')).toBe(KEY_A);
      again.close();
      // opening a file that has it leaves it as it was
      const sql = indexSql(db);
      open().close();
      expect(indexSql(db)).toBe(sql);
      expect(names(db, 'index').filter((n) => n === INDEX)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('a version 4 file whose order_id index cannot be made (something else holds its name) is refused on open as unreadable', () => {
    open().close();
    const db = rawDb();
    try {
      db.exec(`DROP INDEX ${INDEX}`);
      db.exec(`CREATE TABLE ${INDEX} (x INTEGER)`);
    } finally {
      db.close();
    }
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow(new Error('the ledger file could not be read'));
  });

  const AMENDED_INDEX = 'order_events_amended_by_date';
  const AMENDED_SQL = "CREATE INDEX order_events_amended_by_date ON order_events (local_date) WHERE kind = 'amended'";
  const amendedSql = (db: DatabaseSync): string | undefined =>
    (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(AMENDED_INDEX) as { sql: string } | undefined)?.sql;

  it('a new file has the index on the amended rows by local date (step 7b-iii), and the day lookup of them uses it', () => {
    open().close();
    const db = rawDb();
    try {
      expect(names(db, 'index')).toContain(AMENDED_INDEX);
      expect(amendedSql(db)).toBe(AMENDED_SQL);
      expect((db.prepare(`PRAGMA index_info('${AMENDED_INDEX}')`).all() as Array<{ name: string }>).map((c) => c.name)).toEqual(['local_date']);
      const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM order_events WHERE kind = 'amended' AND local_date = '2026-11-18'").all() as Array<{ detail: string }>;
      expect(plan.map((p) => p.detail).join(' ')).toContain(AMENDED_INDEX);
    } finally {
      db.close();
    }
  });

  it('a version 4 file whose amended-by-date index was dropped gets it back on open, keeps its rows, and an open that finds it leaves it as it was', () => {
    const store = open();
    const KEY_A = '3f2b8c1e-9d4a-4e7b-8a61-5c0d2e9f7a13';
    store.commitOrder({
      orderKey: KEY_A, source: 'improvedbroccoli', subaccount: 0, ticker: 'KXTEST-1', eventTicker: 'KXTEST', bookSide: 'bid', yesPrice: 5000, count: 100,
      immediateClose: false, maxCost: 500_000, maxFee: 17_500, localDate: '2026-11-18', atMs: Date.UTC(2026, 10, 18, 12, 0, 3),
    });
    store.close();
    const db = rawDb();
    try {
      db.exec(`DROP INDEX ${AMENDED_INDEX}`);
      expect(names(db, 'index')).not.toContain(AMENDED_INDEX);
      const schemaVersion = (): string => (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value;
      expect(schemaVersion()).toBe('5');
      open().close();
      expect(amendedSql(db)).toBe(AMENDED_SQL);
      expect(schemaVersion()).toBe('5');
      expect(count(db)).toBe(1);
      open().close();
      expect(amendedSql(db)).toBe(AMENDED_SQL);
      expect(names(db, 'index').filter((n) => n === AMENDED_INDEX)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('a version 4 file whose amended-by-date index cannot be made (something else holds its name) is refused on open as unreadable', () => {
    open().close();
    const db = rawDb();
    try {
      db.exec(`DROP INDEX ${AMENDED_INDEX}`);
      db.exec(`CREATE TABLE ${AMENDED_INDEX} (x INTEGER)`);
    } finally {
      db.close();
    }
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow(new Error('the ledger file could not be read'));
  });

  it('refuses UPDATE and DELETE of an order_events row, and keeps the row', () => {
    open().close();
    const db = rawDb();
    try {
      db.exec(insert('k1', 'committed'));
      for (const sql of ["UPDATE order_events SET code = 'x'", 'UPDATE order_events SET at_ms = at_ms', 'UPDATE order_events SET id = id + 5', 'DELETE FROM order_events']) {
        expect(() => db.exec(sql), sql).toThrow('the ledger is append-only');
      }
      expect(count(db)).toBe(1);
      expect((db.prepare('SELECT id, kind, at_ms FROM order_events').get() as { id: number; kind: string; at_ms: number })).toEqual({ id: 1, kind: 'committed', at_ms: 1 });
    } finally {
      db.close();
    }
  });

  it('refuses an INSERT that reuses a stored id, REPLACE included, and keeps the row', () => {
    open().close();
    const db = rawDb();
    try {
      db.exec(insert('k1', 'committed'));
      const same = (verb: string): string => `${verb} INTO order_events (id, order_key, environment, kind, at_ms) VALUES (1, 'other', 'production', 'accepted', 2)`;
      for (const verb of ['INSERT', 'INSERT OR REPLACE', 'REPLACE', 'INSERT OR IGNORE']) {
        expect(() => db.exec(same(verb)), verb).toThrow('the ledger is append-only');
      }
      expect(count(db)).toBe(1);
      expect((db.prepare('SELECT order_key, kind FROM order_events WHERE id = 1').get() as { order_key: string; kind: string })).toEqual({ order_key: 'k1', kind: 'committed' });
      // An id not yet stored is fine.
      db.exec("INSERT INTO order_events (id, order_key, environment, kind, at_ms) VALUES (7, 'k1', 'production', 'accepted', 2)");
      expect(count(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  it('refuses a second committed row for the same order_key, REPLACE included, and keeps the first', () => {
    open().close();
    const db = rawDb();
    try {
      db.exec(insert('k1', 'committed'));
      for (const verb of ['INSERT', 'INSERT OR REPLACE', 'REPLACE', 'INSERT OR IGNORE']) {
        expect(() => db.exec(`${verb} INTO order_events (order_key, environment, kind, at_ms) VALUES ('k1', 'production', 'committed', 9)`), verb).toThrow(
          'the ledger is append-only',
        );
      }
      expect(count(db)).toBe(1);
      expect((db.prepare('SELECT at_ms FROM order_events').get() as { at_ms: number }).at_ms).toBe(1);
      // Other orders' commits, and any number of later steps of the same order, are allowed.
      db.exec(insert('k2', 'committed'));
      db.exec(insert('k1', 'accepted'));
      db.exec(insert('k1', 'accepted'));
      expect(count(db)).toBe(4);
    } finally {
      db.close();
    }
  });

  for (const name of NEW_TRIGGERS) {
    it(`a file lacking ${name} gets it on open, and it then works`, () => {
      open().close();
      const db = rawDb();
      try {
        db.exec(`DROP TRIGGER ${name}`);
        expect(names(db, 'trigger')).not.toContain(name);
        open().close();
        expect(names(db, 'trigger')).toContain(name);
        expect(names(db, 'trigger')).toHaveLength(17);
        db.exec(insert('k1', 'committed'));
        const refused: Record<string, string> = {
          order_events_no_update: "UPDATE order_events SET code = 'x'",
          order_events_no_delete: 'DELETE FROM order_events',
          order_events_no_replace_id: "INSERT INTO order_events (id, order_key, environment, kind, at_ms) VALUES (1, 'k9', 'production', 'accepted', 2)",
          order_events_commit_once: insert('k1', 'committed'),
        };
        expect(() => db.exec(refused[name] as string)).toThrow('the ledger is append-only');
      } finally {
        db.close();
      }
    });
  }

  it('a file lacking every order_events trigger gets all four on open', () => {
    open().close();
    const db = rawDb();
    try {
      for (const name of NEW_TRIGGERS) db.exec(`DROP TRIGGER ${name}`);
      open().close();
      const triggers = names(db, 'trigger');
      for (const name of NEW_TRIGGERS) expect(triggers).toContain(name);
    } finally {
      db.close();
    }
  });

  const KEY = '3f2b8c1e-9d4a-4e7b-8a61-5c0d2e9f7a13';
  const AT = Date.UTC(2026, 10, 18, 12, 0, 3);
  const commit = {
    orderKey: KEY,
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
    atMs: AT,
  } as const;

  it('a commit is allowed for a key that already has a step row but no commit row (the trigger fires on a second commit only)', () => {
    open().close();
    const db = rawDb();
    try {
      db.exec(`INSERT INTO order_events (order_key, environment, kind, at_ms) VALUES ('${KEY}', 'production', 'accepted', 1)`);
    } finally {
      db.close();
    }
    const store = open();
    expect(store.commitOrder(commit)).toBe('committed');
    expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['accepted', 'committed']);
  });

  it('a production store writes its own environment for a commit and for a step', () => {
    const environment = 'production';
    const file = `${environment}.db`;
    const store = open(environment, file);
    expect(store.commitOrder(commit)).toBe('committed');
    expect(store.addOrderStep({ orderKey: KEY, kind: 'accepted', atMs: AT + 1_000, orderId: 'kalshi-order-1' })).toBe('added');
    const db = new DatabaseSync(tmp.file('sub', file));
    try {
      const rows = db.prepare('SELECT kind, environment FROM order_events ORDER BY id').all() as Array<{ kind: string; environment: string }>;
      expect(rows).toEqual([
        { kind: 'committed', environment },
        { kind: 'accepted', environment },
      ]);
    } finally {
      db.close();
    }
  });
});

describe('the update to version 5 (step 9c-iii: audit_log; version 4 was step 7b-iii, no table change): a checked backup first', () => {
  const KEY = '3f2b8c1e-9d4a-4e7b-8a61-5c0d2e9f7a13';
  const AT = Date.UTC(2026, 10, 18, 12, 0, 3);
  const BACKUPS = (): string => tmp.file('sub', 'ledger-backups');
  const ORDER_TRIGGERS = ['order_events_no_update', 'order_events_no_delete', 'order_events_no_replace_id', 'order_events_commit_once'];
  const FAILED = 'the ledger file could not be backed up before its update';

  function version(file = tmp.file('sub', 'ledger.db')): string {
    const db = new DatabaseSync(file);
    try {
      return (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value;
    } finally {
      db.close();
    }
  }

  /** Every row of the tables given (the data tables, not meta, which carries the version), as text. */
  function held(tables: readonly string[], file = tmp.file('sub', 'ledger.db')): string {
    const db = new DatabaseSync(file);
    try {
      return JSON.stringify(tables.map((t) => (db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() as unknown[]).map((r) => ({ ...(r as object) }))));
    } finally {
      db.close();
    }
  }

  /** Every table, index and trigger of the file, with its SQL (`withoutAudit`: leaving out `audit_log` and its index and triggers, which version 5 adds). */
  function schemaOf(withoutAudit = false): string {
    const db = rawDb();
    try {
      const rows = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
      return JSON.stringify(rows.map((r) => ({ ...(r as object) })).filter((r) => !withoutAudit || !(r as { name: string }).name.startsWith('audit_log')));
    } finally {
      db.close();
    }
  }

  function count(db: DatabaseSync, table: string): number {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }

  const TABLES = {
    1: ['fills', 'fill_conflicts'],
    2: ['fills', 'fill_conflicts', 'records'],
    3: ['fills', 'fill_conflicts', 'records', 'order_events'],
    4: ['fills', 'fill_conflicts', 'records', 'order_events'],
  } as const;
  const AUDIT_TRIGGERS = ['audit_log_no_update', 'audit_log_no_delete', 'audit_log_no_replace_id'];

  /**
   * A new file holding 2 fills (one with a conflicting copy kept), then (from version 2) 3 records and (version 3) 2 order rows, taken back
   * to the version given (version 5's `audit_log` dropped; version 4 had no table change from version 3).
   */
  function makeFile(from: 1 | 2 | 3 | 4): void {
    const store = LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production');
    expect(store.addFill(input(full()))).toBe('added');
    expect(store.addFill(input(full({ tradeId: 'trade-2', subaccount: 0 })))).toBe('added');
    expect(store.addFill(input(full({ yesPrice: 4_300 })))).toBe('conflict');
    for (let i = 0; i < 3 && from >= 2; i += 1) {
      expect(store.addRecord({ kind: 'deposit', key: `dep-${i}`, receivedAtMs: 1_800_000_001_000 + i, raw: `{"i":${i}}` })).toBe('added');
    }
    if (from >= 3) {
      expect(
        store.commitOrder({
          orderKey: KEY, source: 'improvedbroccoli', subaccount: 0, ticker: 'KXTEST-1', eventTicker: 'KXTEST', bookSide: 'bid', yesPrice: 5000, count: 100,
          immediateClose: false, maxCost: 500_000, maxFee: 17_500, localDate: '2026-11-18', atMs: AT,
        }),
      ).toBe('committed');
      expect(store.addOrderStep({ orderKey: KEY, kind: 'accepted', atMs: AT + 1_000, orderId: 'K-1' })).toBe('added');
    }
    store.close();
    const db = rawDb();
    try {
      for (const t of AUDIT_TRIGGERS) db.exec(`DROP TRIGGER ${t}`);
      db.exec('DROP TABLE audit_log'); // its index goes with it
      if (from < 3) {
        for (const t of ORDER_TRIGGERS) db.exec(`DROP TRIGGER ${t}`);
        db.exec('DROP TABLE order_events'); // its indexes go with it
      }
      if (from < 2) {
        for (const t of ['records_no_update', 'records_no_delete', 'records_no_replace_id', 'records_once']) db.exec(`DROP TRIGGER ${t}`);
        db.exec('DROP TABLE records');
      }
      db.exec(`UPDATE meta SET value = '${from}' WHERE key = 'schema_version'`);
    } finally {
      db.close();
    }
  }

  it.each([3, 4] as const)('a version %i file with fills, records and order rows opens as version 5 after a checked backup that holds every row, only audit_log added', (from) => {
    makeFile(from);
    expect(version()).toBe(String(from));
    const rowsBefore = held(TABLES[from]);
    const schemaBefore = schemaOf();
    const store = open();
    expect(store.schemaVersion()).toBe(5);
    expect(store.quickCheck()).toBe(true);
    expect(store.fillCount()).toBe(2);
    expect(store.conflictCount()).toBe(1);
    expect(store.recordCount()).toBe(3);
    expect(store.orderSteps(KEY).map((e) => e.kind)).toEqual(['committed', 'accepted']);
    expect(store.auditCount()).toBe(0);
    store.close();
    expect(version()).toBe('5');
    expect(held(TABLES[from])).toBe(rowsBefore);
    expect(schemaOf(true)).toBe(schemaBefore);
    expect(schemaOf()).not.toBe(schemaBefore);

    const files = readdirSync(BACKUPS());
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(new RegExp(`^ledger-v${from}-before-v5-\\d{8}T\\d{6}Z\\.db$`));
    const backupFile = tmp.file('sub', 'ledger-backups', files[0] as string);
    expect(version(backupFile)).toBe(String(from));
    expect(held(TABLES[from], backupFile)).toBe(rowsBefore);
    const backup = new DatabaseSync(backupFile, { readOnly: true });
    try {
      expect(backup.prepare('PRAGMA quick_check').all()).toEqual([{ quick_check: 'ok' }]);
      expect(count(backup, 'fills')).toBe(2);
      expect(count(backup, 'fill_conflicts')).toBe(1);
      expect(count(backup, 'records')).toBe(3);
      expect(count(backup, 'order_events')).toBe(2);
    } finally {
      backup.close();
    }
  });

  it.each([1, 2, 3, 4] as const)('a version %i file (without the amended-by-date index) opens as version 5 with it', (from) => {
    makeFile(from);
    if (from === 3) {
      const db0 = rawDb();
      try {
        db0.exec('DROP INDEX order_events_amended_by_date'); // a real version 3 file never had it
      } finally {
        db0.close();
      }
    }
    expect(version()).toBe(String(from));
    open().close();
    expect(version()).toBe('5');
    const db = rawDb();
    try {
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'order_events_amended_by_date'").get() as { sql: string } | undefined;
      expect(row?.sql).toBe("CREATE INDEX order_events_amended_by_date ON order_events (local_date) WHERE kind = 'amended'");
    } finally {
      db.close();
    }
  });

  it('a version 3 file whose backup cannot be made stays version 3 with every row, nothing is left behind, and the open is refused', () => {
    makeFile(3);
    const rowsBefore = held(TABLES[3]);
    const schemaBefore = schemaOf();
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('VACUUM')) throw new Error('disk full');
      return real.call(this, sql);
    });
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow(FAILED);
    vi.restoreAllMocks();
    expect(version()).toBe('3');
    expect(held(TABLES[3])).toBe(rowsBefore);
    expect(schemaOf()).toBe(schemaBefore);
    expect(readdirSync(BACKUPS())).toEqual([]);
    // the next open, with the backup working, does the update
    expect(open().schemaVersion()).toBe(5);
    expect(readdirSync(BACKUPS())).toHaveLength(1);
  });

  it('a version 3 file whose backup fails its check is refused, the backup removed, and the file stays version 3', () => {
    makeFile(3);
    const rowsBefore = held(TABLES[3]);
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = real.call(this, sql);
      if (!sql.startsWith('VACUUM')) return statement;
      return {
        run: (target: string) => {
          const result = statement.run(target);
          const copy = new DatabaseSync(target);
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
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow(FAILED);
    vi.restoreAllMocks();
    expect(version()).toBe('3');
    expect(held(TABLES[3])).toBe(rowsBefore);
    expect(readdirSync(BACKUPS())).toEqual([]);
  });

  it('a file already at version 5 opens with no backup, now or on a later open', () => {
    makeFile(3);
    open().close();
    expect(readdirSync(BACKUPS())).toHaveLength(1);
    rmSync(BACKUPS(), { recursive: true });
    open().close();
    open().close();
    expect(version()).toBe('5');
    expect(() => readdirSync(BACKUPS())).toThrow();
  });

  it('a new file is made at version 5 with no backup and no ledger-backups folder', () => {
    open().close();
    expect(version()).toBe('5');
    expect(() => readdirSync(BACKUPS())).toThrow();
  });

  it('a file at version 6 is refused as newer, with nothing changed and no backup', () => {
    makeFile(3);
    const db = rawDb();
    db.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
    db.close();
    const rowsBefore = held(TABLES[3]);
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file is newer than this improvedbroccoli');
    expect(version()).toBe('6');
    expect(held(TABLES[3])).toBe(rowsBefore);
    expect(() => readdirSync(BACKUPS())).toThrow();
  });

  it('a version 5 file whose audit_log is missing is refused as unreadable', () => {
    open().close();
    const db = rawDb();
    try {
      for (const t of AUDIT_TRIGGERS) db.exec(`DROP TRIGGER ${t}`);
      db.exec('DROP TABLE audit_log');
    } finally {
      db.close();
    }
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be read');
  });

  it('a version 5 file without audit_log is refused as unreadable even when triggers of its names exist on another table', () => {
    open().close();
    const db = rawDb();
    try {
      for (const t of AUDIT_TRIGGERS) db.exec(`DROP TRIGGER ${t}`);
      db.exec('DROP TABLE audit_log');
      db.exec('CREATE TABLE other (x INTEGER)');
      db.exec('CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON other BEGIN SELECT 1; END');
      db.exec('CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON other BEGIN SELECT 1; END');
      db.exec('CREATE TRIGGER audit_log_no_replace_id BEFORE INSERT ON other BEGIN SELECT 1; END');
    } finally {
      db.close();
    }
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be read');
  });

  it.each([1, 2] as const)('a version %s file goes straight to version 5 with one backup of its own name, every row unchanged', (from) => {
    makeFile(from);
    expect(version()).toBe(String(from));
    const rowsBefore = held(TABLES[from]);
    const store = open();
    expect(store.schemaVersion()).toBe(5);
    expect(store.fillCount()).toBe(2);
    expect(store.conflictCount()).toBe(1);
    expect(store.recordCount()).toBe(from === 1 ? 0 : 3);
    store.close();
    expect(version()).toBe('5');
    expect(held(TABLES[from])).toBe(rowsBefore);
    const files = readdirSync(BACKUPS());
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(new RegExp(`^ledger-v${from}-before-v5-\\d{8}T\\d{6}Z\\.db$`));
    const backupFile = tmp.file('sub', 'ledger-backups', files[0] as string);
    expect(version(backupFile)).toBe(String(from));
    expect(held(TABLES[from], backupFile)).toBe(rowsBefore);
    const db = rawDb();
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
      expect(tables).toEqual(['audit_log', 'fill_conflicts', 'fills', 'meta', 'order_events', 'records']);
      expect(count(db, 'order_events')).toBe(0);
      expect(count(db, 'audit_log')).toBe(0);
    } finally {
      db.close();
    }
  });

  it('a version 4 file whose backup cannot be made stays version 4, without audit_log, and the open is refused', () => {
    makeFile(4);
    const rowsBefore = held(TABLES[4]);
    const schemaBefore = schemaOf();
    const real = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('VACUUM')) throw new Error('disk full');
      return real.call(this, sql);
    });
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow(FAILED);
    vi.restoreAllMocks();
    expect(version()).toBe('4');
    expect(held(TABLES[4])).toBe(rowsBefore);
    expect(schemaOf()).toBe(schemaBefore);
    expect(readdirSync(BACKUPS())).toEqual([]);
  });

  it('a version 4 file whose update fails part-way rolls back to version 4 and keeps the backup', () => {
    makeFile(4);
    const rowsBefore = held(TABLES[4]);
    const schemaBefore = schemaOf();
    const db = rawDb();
    try {
      db.exec('CREATE TABLE other (x INTEGER)');
      db.exec('CREATE INDEX audit_log_by_time ON other (x)'); // the update's CREATE TABLE works, then its CREATE INDEX fails
    } finally {
      db.close();
    }
    expect(() => LedgerStore.open(tmp.file('sub', 'ledger.db'), 'production')).toThrow('the ledger file could not be updated');
    expect(version()).toBe('4');
    expect(held(TABLES[4])).toBe(rowsBefore);
    const after = rawDb();
    try {
      const names = (after.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'audit_log%'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(names).toEqual(['audit_log_by_time']); // the table made in the failed update is gone
    } finally {
      after.close();
    }
    expect(schemaOf().length).toBeGreaterThan(schemaBefore.length);
    expect(readdirSync(BACKUPS())).toHaveLength(1);
  });
});

describe('audit_log (schema version 5; step 9c-iii, KaDesk\'s decisions 40 point 5 and 43 point 6)', () => {
  const KEY = '3f2b8c1e-9d4a-4e7b-8a61-5c0d2e9f7a13';
  const AT = 1_800_000_000_000;
  const names = (db: DatabaseSync, type: 'trigger' | 'index'): string[] =>
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = '${type}' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);
  const count = (db: DatabaseSync): number => (db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n;
  const raw = (kind: string, id = ''): string =>
    `INSERT INTO audit_log (${id ? 'id, ' : ''}at_ms, source, kind, outcome, received_at_ms) VALUES (${id ? id + ', ' : ''}1, 'core', '${kind}', 'placed', 1)`;

  it('a new file has the table with its columns, the index on at_ms and the three triggers', () => {
    open().close();
    const db = rawDb();
    try {
      const cols = (db.prepare("SELECT name FROM pragma_table_info('audit_log')").all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toEqual(['id', 'at_ms', 'source', 'kind', 'order_key', 'ticker', 'outcome', 'code', 'received_at_ms']);
      expect(names(db, 'index')).toContain('audit_log_by_time');
      expect((db.prepare("PRAGMA index_info('audit_log_by_time')").all() as Array<{ name: string }>).map((c) => c.name)).toEqual(['at_ms']);
      expect(names(db, 'trigger').filter((n) => n.startsWith('audit_log'))).toEqual(['audit_log_no_delete', 'audit_log_no_replace_id', 'audit_log_no_update']);
    } finally {
      db.close();
    }
  });

  it("the table's own checks refuse an unknown source or kind", () => {
    open().close();
    const db = rawDb();
    try {
      db.exec(raw('intent'));
      expect(() => db.exec(raw('other'))).toThrow(/CHECK constraint/);
      expect(() => db.exec("INSERT INTO audit_log (at_ms, source, kind, outcome, received_at_ms) VALUES (1, 'feed', 'intent', 'placed', 1)")).toThrow(/CHECK constraint/);
      expect(() => db.exec("INSERT INTO audit_log (at_ms, source, kind, received_at_ms) VALUES (1, 'core', 'intent', 1)")).toThrow(/NOT NULL/);
      expect(count(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  it('refuses UPDATE and DELETE of a row, and keeps it', () => {
    open().close();
    const db = rawDb();
    try {
      db.exec(raw('intent'));
      for (const sql of ["UPDATE audit_log SET outcome = 'x'", 'UPDATE audit_log SET at_ms = at_ms', 'UPDATE audit_log SET id = id + 5', 'DELETE FROM audit_log']) {
        expect(() => db.exec(sql), sql).toThrow('the ledger is append-only');
      }
      expect(count(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  it('refuses an INSERT that reuses a stored id, REPLACE included, and keeps the row; a new id is fine', () => {
    open().close();
    const db = rawDb();
    try {
      db.exec(raw('intent'));
      for (const verb of ['INSERT', 'INSERT OR REPLACE', 'REPLACE', 'INSERT OR IGNORE']) {
        expect(() => db.exec(`${verb} INTO audit_log (id, at_ms, source, kind, outcome, received_at_ms) VALUES (1, 2, 'main', 'lock', 'locked', 2)`), verb).toThrow(
          'the ledger is append-only',
        );
      }
      expect((db.prepare('SELECT kind FROM audit_log WHERE id = 1').get() as { kind: string }).kind).toBe('intent');
      db.exec(raw('cancel', '7'));
      expect(count(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  it('the stored-id rule looks at the id column only: a row whose at_ms differs from its id is protected, and an id equal to a stored at_ms is free', () => {
    open().close();
    const db = rawDb();
    try {
      db.exec("INSERT INTO audit_log (id, at_ms, source, kind, outcome, received_at_ms) VALUES (3, 500, 'core', 'intent', 'placed', 1)");
      for (const verb of ['INSERT', 'INSERT OR REPLACE', 'REPLACE']) {
        expect(() => db.exec(`${verb} INTO audit_log (id, at_ms, source, kind, outcome, received_at_ms) VALUES (3, 9, 'main', 'lock', 'locked', 2)`), verb).toThrow(
          'the ledger is append-only',
        );
      }
      expect((db.prepare('SELECT at_ms FROM audit_log WHERE id = 3').get() as { at_ms: number }).at_ms).toBe(500);
      db.exec("INSERT INTO audit_log (id, at_ms, source, kind, outcome, received_at_ms) VALUES (500, 9, 'main', 'lock', 'locked', 2)");
      expect(count(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  for (const name of ['audit_log_no_update', 'audit_log_no_delete', 'audit_log_no_replace_id']) {
    it(`a file lacking ${name} gets it on open, and it then works`, () => {
      open().close();
      const db = rawDb();
      try {
        db.exec(`DROP TRIGGER ${name}`);
        open().close();
        expect(names(db, 'trigger')).toContain(name);
        db.exec(raw('intent'));
        const refused: Record<string, string> = {
          audit_log_no_update: "UPDATE audit_log SET outcome = 'x'",
          audit_log_no_delete: 'DELETE FROM audit_log',
          audit_log_no_replace_id: raw('lock', '1'),
        };
        expect(() => db.exec(refused[name] as string)).toThrow('the ledger is append-only');
      } finally {
        db.close();
      }
    });
  }

  it('addAudit stores every field, stamps the store clock, and auditRows reads them back (an absent field left out)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_123_456);
    const store = open('production');
    expect(store.auditCount()).toBe(0);
    expect(store.auditRows()).toEqual([]);
    expect(store.addAudit({ atMs: AT, source: 'core', kind: 'intent', orderKey: KEY, ticker: 'KXTEST-26JAN01-A', outcome: 'refused', code: 'cap_exceeded-1' })).toBe('added');
    expect(store.addAudit({ atMs: 0, source: 'main', kind: 'lock', outcome: 'locked' })).toBe('added');
    expect(store.auditCount()).toBe(2);
    expect(store.auditRows()).toEqual([
      { id: 1, atMs: AT, source: 'core', kind: 'intent', orderKey: KEY, ticker: 'KXTEST-26JAN01-A', outcome: 'refused', code: 'cap_exceeded-1', receivedAtMs: 1_800_000_123_456 },
      { id: 2, atMs: 0, source: 'main', kind: 'lock', outcome: 'locked', receivedAtMs: 1_800_000_123_456 },
    ]);
    const row = connectionOf(store).prepare('SELECT order_key, ticker, code FROM audit_log WHERE id = 2').get() as Record<string, unknown>;
    expect({ ...row }).toEqual({ order_key: null, ticker: null, code: null });
    store.close();
    const again = open('production');
    expect(again.auditCount()).toBe(2);
  });

  it('the accepted pairs: core with an intent or a cancel (a key and a ticker allowed), main with a lock, unlock, latch or re-arm', () => {
    const store = open();
    for (const kind of ['intent', 'cancel'] as const) {
      expect(store.addAudit({ atMs: AT, source: 'core', kind, orderKey: KEY, ticker: 'KXTEST-1', outcome: 'placed' })).toBe('added');
    }
    for (const kind of ['lock', 'unlock', 'latch', 'rearm'] as const) {
      expect(store.addAudit({ atMs: AT, source: 'main', kind, outcome: 'locked', code: 'tray' })).toBe('added');
    }
    expect(store.auditCount()).toBe(6);
    expect(store.auditRows().map((r) => r.kind)).toEqual(['intent', 'cancel', 'lock', 'unlock', 'latch', 'rearm']);
  });

  const GOOD = { atMs: AT, source: 'core', kind: 'intent', orderKey: KEY, ticker: 'KXTEST-1', outcome: 'placed', code: 'ok_1-x' } as const;
  const BAD: Array<[string, Record<string, unknown>]> = [
    ['no atMs', { atMs: undefined }],
    ['a negative atMs', { atMs: -1 }],
    ['a fractional atMs', { atMs: 1.5 }],
    ['an unsafe atMs', { atMs: 2 ** 53 }],
    ['a string atMs', { atMs: '1' }],
    ['a NaN atMs', { atMs: Number.NaN }],
    ['an unknown source', { source: 'feed' }],
    ['no source', { source: undefined }],
    ['an unknown kind', { kind: 'other' }],
    ['no kind', { kind: undefined }],
    ['an order key in upper case', { orderKey: KEY.toUpperCase() }],
    ['an order key that is not a UUID', { orderKey: 'kalshi:abc' }],
    ['an empty order key', { orderKey: '' }],
    ['a numeric order key', { orderKey: 5 }],
    ['a null order key', { orderKey: null }],
    ['an order key that is an array holding a UUID', { orderKey: [KEY] }],
    ['an unknown source with a lock (the table check alone would refuse it)', { source: 'feed', kind: 'lock', orderKey: undefined, ticker: undefined }],
    ['an unknown source with an unlock', { source: 'feed', kind: 'unlock', orderKey: undefined, ticker: undefined }],
    ['a numeric source with a lock', { source: 5, kind: 'lock', orderKey: undefined, ticker: undefined }],
    ['no source with a lock', { source: undefined, kind: 'lock', orderKey: undefined, ticker: undefined }],
    ['main with an unknown kind', { source: 'main', kind: 'other', orderKey: undefined, ticker: undefined }],
    ['main with no kind', { source: 'main', kind: undefined, orderKey: undefined, ticker: undefined }],
    ['main with a numeric kind', { source: 'main', kind: 5, orderKey: undefined, ticker: undefined }],
    ['a null ticker', { ticker: null }],
    ['an empty ticker', { ticker: '' }],
    ['a ticker with a control character', { ticker: 'KX\nTEST' }],
    ['a ticker of 201 characters', { ticker: 'K'.repeat(201) }],
    ['a numeric ticker', { ticker: 5 }],
    ['a ticker on a lock', { kind: 'lock', source: 'main', orderKey: undefined, ticker: 'KXTEST-1' }],
    ['a ticker on a latch', { kind: 'latch', source: 'main', orderKey: undefined, ticker: 'KXTEST-1' }],
    ['an order key on a lock', { source: 'main', kind: 'lock', ticker: undefined }],
    ['an order key on a rearm', { source: 'main', kind: 'rearm', ticker: undefined }],
    ['main with an intent', { source: 'main', orderKey: undefined, ticker: undefined }],
    ['main with a cancel', { source: 'main', kind: 'cancel', orderKey: undefined, ticker: undefined }],
    ['core with a lock', { kind: 'lock', orderKey: undefined, ticker: undefined }],
    ['core with an unlock', { kind: 'unlock', orderKey: undefined, ticker: undefined }],
    ['core with a latch', { kind: 'latch', orderKey: undefined, ticker: undefined }],
    ['core with a rearm', { kind: 'rearm', orderKey: undefined, ticker: undefined }],
    ['no outcome', { outcome: undefined }],
    ['an empty outcome', { outcome: '' }],
    ['an outcome of 41 characters', { outcome: 'a'.repeat(41) }],
    ['an outcome in upper case', { outcome: 'Placed' }],
    ['an outcome with a digit', { outcome: 'placed1' }],
    ['an outcome with a space', { outcome: 'not placed' }],
    ['an outcome with an underscore', { outcome: 'not_placed' }],
    ['a null outcome', { outcome: null }],
    ['an empty code', { code: '' }],
    ['a code of 81 characters', { code: 'a'.repeat(81) }],
    ['a code in upper case', { code: 'Bad' }],
    ['a code with a space', { code: 'bad code' }],
    ['a code with a dot', { code: 'bad.code' }],
    ['a numeric code', { code: 5 }],
    ['a null code', { code: null }],
  ];
  it.each(BAD)('addAudit refuses %s with a fixed phrase and writes nothing', (_name, over) => {
    const store = open();
    expect(() => store.addAudit({ ...GOOD, ...over } as never)).toThrow(new Error('an audit row could not be read'));
    expect(store.auditCount()).toBe(0);
  });

  it.each([null, undefined, 'x', 5, [], [GOOD]])('addAudit refuses an input that is not an object (%j)', (value) => {
    const store = open();
    expect(() => store.addAudit(value as never)).toThrow('an audit row could not be read');
    expect(store.auditCount()).toBe(0);
  });

  it('addAudit takes the limits of each field (outcome 40, code 80, ticker 200, atMs the largest safe integer)', () => {
    const store = open();
    expect(
      store.addAudit({ atMs: Number.MAX_SAFE_INTEGER, source: 'core', kind: 'cancel', orderKey: KEY, ticker: 'K'.repeat(200), outcome: 'a-'.repeat(20), code: 'z9_-'.repeat(20) }),
    ).toBe('added');
    expect(store.auditRows()[0]?.code).toHaveLength(80);
  });

  it('addAudit throws a different phrase when the clock is not a safe integer (a failed write, not a bad row), and writes nothing', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Number.NaN);
    const store = open();
    expect(() => store.addAudit(GOOD)).toThrow(new Error('the ledger clock could not be read'));
    expect(store.auditCount()).toBe(0);
  });

  it.each([1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])('addAudit refuses a clock of %s (not a non-negative safe integer) with the clock phrase, and writes nothing', (now) => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const store = open();
    expect(() => store.addAudit(GOOD)).toThrow(new Error('the ledger clock could not be read'));
    expect(store.auditCount()).toBe(0);
  });

  it('addAudit takes a clock of 0', () => {
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const store = open();
    expect(store.addAudit(GOOD)).toBe('added');
    expect(store.auditRows()[0]?.receivedAtMs).toBe(0);
  });

  it('auditRows takes a limit of 1 and gives the first row only, and the same after an id', () => {
    const store = open();
    for (let i = 0; i < 3; i += 1) store.addAudit({ atMs: 100 + i, source: 'main', kind: 'lock', outcome: 'locked', code: `n${i}` });
    expect(store.auditRows(0, 1).map((r) => r.id)).toEqual([1]);
    expect(store.auditRows(1, 1).map((r) => r.id)).toEqual([2]);
  });

  it('auditRows is oldest first by id (not by atMs), pages after an id, and refuses a bad request', () => {
    const store = open();
    for (let i = 0; i < 5; i += 1) store.addAudit({ atMs: 100 - i, source: 'main', kind: 'lock', outcome: 'locked', code: `n${i}` });
    expect(store.auditRows().map((r) => r.code)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
    expect(store.auditRows(0, 2).map((r) => r.id)).toEqual([1, 2]);
    expect(store.auditRows(2, 2).map((r) => r.id)).toEqual([3, 4]);
    expect(store.auditRows(4, 2).map((r) => r.id)).toEqual([5]);
    expect(store.auditRows(5)).toEqual([]);
    expect(store.auditRows(99)).toEqual([]);
    for (const [after, limit] of [[-1, 1], [1.5, 1], [0, 0], [0, -1], [0, 1.5], [0, 10_001], [Number.NaN, 1]] as const) {
      expect(() => store.auditRows(after, limit), `${after},${limit}`).toThrow('a request could not be read');
    }
    expect(store.auditRows(0, 10_000)).toHaveLength(5);
  });

  it('an audit row survives a reopen and is not changed by a later open', () => {
    const a = open();
    a.addAudit(GOOD);
    const before = a.auditRows();
    a.close();
    const b = open();
    expect(b.auditRows()).toEqual(before);
    expect(b.addAudit({ ...GOOD, outcome: 'unknown' })).toBe('added');
    expect(b.auditRows().map((r) => r.id)).toEqual([1, 2]);
  });

  it('a version 4 file with rows migrates to 5 and the new table takes rows at once', () => {
    const store = open();
    expect(store.addFill(input(full()))).toBe('added');
    store.close();
    const db = rawDb();
    try {
      for (const t of ['audit_log_no_update', 'audit_log_no_delete', 'audit_log_no_replace_id']) db.exec(`DROP TRIGGER ${t}`);
      db.exec('DROP TABLE audit_log');
      db.exec("UPDATE meta SET value = '4' WHERE key = 'schema_version'");
    } finally {
      db.close();
    }
    const migrated = open();
    expect(migrated.schemaVersion()).toBe(5);
    expect(migrated.fillCount()).toBe(1);
    expect(migrated.addAudit(GOOD)).toBe('added');
    expect(migrated.auditCount()).toBe(1);
    expect(readdirSync(tmp.file('sub', 'ledger-backups'))).toHaveLength(1);
  });
});
