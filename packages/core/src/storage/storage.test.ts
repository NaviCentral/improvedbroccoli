import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, userVersion, type Migration } from './migrations';
import { serveStore, StorageClient } from './rpc';
import { MARKETDATA_MIGRATIONS, MarketDataStore, marketDataDir, META_ENVIRONMENT, type DataEnvironment } from './store';
import { useTempDir } from '../test-support/temp-dir';

const open: { close(): void }[] = [];

const tmp = useTempDir('improvedbroccoli-test-');
afterEach(async () => {
  while (open.length) {
    try {
      open.pop()!.close();
    } catch {
      /* already closed by the test, e.g. through a shutdown message */
    }
  }
});

async function openStore(migrations?: readonly Migration[]): Promise<MarketDataStore> {
  const s = await MarketDataStore.open(tmp.dir, 'production', migrations);
  open.push(s);
  return s;
}

/** The number of shipped migrations. The tests below add one more on top. */
const SHIPPED = MARKETDATA_MIGRATIONS.length;
const v2: Migration = {
  version: SHIPPED + 1,
  name: 'things',
  up(db) {
    db.exec('CREATE TABLE things (id INTEGER PRIMARY KEY, n INTEGER NOT NULL) STRICT');
  },
};
const withV2 = [...MARKETDATA_MIGRATIONS, v2];

const files = async () => (await readdir(tmp.dir)).filter((f) => !f.endsWith('-wal') && !f.endsWith('-shm'));

describe('MarketDataStore', () => {
  it('creates the database at the latest version, with no backup for a fresh file', async () => {
    const s = await openStore();
    expect(s.schemaVersion()).toBe(MARKETDATA_MIGRATIONS.length);
    expect(s.migration.from).toBe(0);
    expect(s.migration.backup).toBeUndefined();
    expect(await files()).toEqual(['marketdata.db']);
    expect(s.quickCheck()).toBe('ok');
  });

  it('round-trips metadata and keeps it across a reopen', async () => {
    const a = await openStore();
    expect(a.getMeta('k')).toBeNull();
    a.setMeta('k', 'one');
    a.setMeta('k', 'two'); // upsert
    expect(a.getMeta('k')).toBe('two');
    a.close();
    open.length = 0;
    const b = await openStore();
    expect(b.getMeta('k')).toBe('two');
    expect(b.migration).toEqual({ from: MARKETDATA_MIGRATIONS.length, to: MARKETDATA_MIGRATIONS.length });
  });

  it('uses write-ahead logging', async () => {
    const s = await openStore();
    s.close();
    open.length = 0;
    const db = new DatabaseSync(tmp.file('marketdata.db'));
    open.push(db);
    const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    expect(mode.journal_mode).toBe('wal');
  });
});

describe('the production data folder', () => {
  it('records the environment when it makes the file, and opens it again for the same one', async () => {
    const a = await openStore();
    expect(a.getMeta(META_ENVIRONMENT)).toBe('production');
    a.close();
    open.length = 0;
    const b = await openStore();
    expect(b.getMeta(META_ENVIRONMENT)).toBe('production');
  });

  /** Makes a file whose recorded environment is `value` (a demo file, as the cut-over's imported data might hold). */
  async function fileRecording(value: string): Promise<void> {
    (await openStore()).close();
    open.length = 0;
    const raw = new DatabaseSync(tmp.file('marketdata.db'));
    raw.prepare('UPDATE meta SET value = ? WHERE key = ?').run(value, META_ENVIRONMENT);
    raw.close();
  }

  it('refuses a file made for demo, before migrating it or taking a backup', async () => {
    await fileRecording('demo');
    await expect(MarketDataStore.open(tmp.dir, 'production', withV2)).rejects.toThrow('this market-data file is for demo, not production');
    const db = new DatabaseSync(tmp.file('marketdata.db'));
    open.push(db);
    expect(userVersion(db)).toBe(SHIPPED); // not migrated
    expect(await files()).toEqual(['marketdata.db']); // no backup taken
  });

  it("leaves a refused file's journal mode as it was", async () => {
    const raw = new DatabaseSync(tmp.file('marketdata.db'));
    raw.exec('PRAGMA journal_mode = DELETE');
    await migrate(raw, MARKETDATA_MIGRATIONS, { file: tmp.file('marketdata.db'), keepBackups: 1 });
    raw.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(META_ENVIRONMENT, 'demo');
    raw.close();
    await expect(MarketDataStore.open(tmp.dir, 'production')).rejects.toThrow('this market-data file is for demo, not production');
    const db = new DatabaseSync(tmp.file('marketdata.db'));
    open.push(db);
    expect((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('delete');
  });

  it('names a recorded environment it does not know as unknown, and refuses it', async () => {
    await fileRecording('staging');
    await expect(MarketDataStore.open(tmp.dir, 'production')).rejects.toThrow('this market-data file is for an unknown environment, not production');
  });

  it('records the environment in a file whose first open stopped before recording it', async () => {
    const raw = new DatabaseSync(tmp.file('marketdata.db'));
    await migrate(raw, MARKETDATA_MIGRATIONS, { file: tmp.file('marketdata.db'), keepBackups: 1 });
    raw.close();
    const s = await MarketDataStore.open(tmp.dir, 'production');
    open.push(s);
    expect(s.getMeta(META_ENVIRONMENT)).toBe('production');
  });

  it('refuses a file another opener recorded for demo while this one migrated it', async () => {
    const meanwhile: Migration = {
      version: SHIPPED + 1,
      name: 'another opener records demo',
      up: (d) => d.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(META_ENVIRONMENT, 'demo'),
    };
    await expect(MarketDataStore.open(tmp.dir, 'production', [...MARKETDATA_MIGRATIONS, meanwhile])).rejects.toThrow(
      'this market-data file is for demo, not production',
    );
  });

  it('refuses any environment but production at run time (demo included), and makes no file', async () => {
    for (const env of ['staging', 'demo']) {
      await expect(MarketDataStore.open(tmp.dir, env as unknown as DataEnvironment)).rejects.toThrow('no data environment given');
      await expect(MarketDataStore.openReader(tmp.dir, env as unknown as DataEnvironment)).rejects.toThrow('no data environment given');
    }
    expect(await files()).toEqual([]);
  });

  it('never lets setMeta change the recorded environment', async () => {
    const s = await openStore();
    expect(() => s.setMeta(META_ENVIRONMENT, 'demo')).toThrow('recorded only when the file is first opened');
    expect(s.getMeta(META_ENVIRONMENT)).toBe('production');
  });

  it('the reader refuses a demo file, and one with no environment recorded', async () => {
    await fileRecording('demo');
    await expect(MarketDataStore.openReader(tmp.dir, 'production')).rejects.toThrow('this market-data file is for demo, not production');
    const raw = new DatabaseSync(tmp.file('marketdata.db'));
    raw.prepare('UPDATE meta SET value = ? WHERE key = ?').run('production', META_ENVIRONMENT);
    raw.close();
    (await MarketDataStore.openReader(tmp.dir, 'production')).close();
    const raw2 = new DatabaseSync(tmp.file('marketdata.db'));
    raw2.prepare('DELETE FROM meta WHERE key = ?').run(META_ENVIRONMENT);
    raw2.close();
    await expect(MarketDataStore.openReader(tmp.dir, 'production')).rejects.toThrow('the reader found no environment recorded');
  });

  it('keeps the production data in its own folder', () => {
    expect(marketDataDir(tmp.dir, 'production')).toBe(path.join(tmp.dir, 'production'));
    expect(() => marketDataDir(tmp.dir, '' as DataEnvironment)).toThrow('no data environment given');
    expect(() => marketDataDir(tmp.dir, 'demo' as unknown as DataEnvironment)).toThrow('no data environment given');
  });
});

describe('migrations', () => {
  it('backs up an existing database before migrating it, and keeps its data', async () => {
    const a = await openStore();
    a.setMeta('keep', 'me');
    a.close();
    open.length = 0;

    const b = await openStore(withV2);
    expect(b.schemaVersion()).toBe(SHIPPED + 1);
    expect(b.migration.from).toBe(SHIPPED);
    expect(b.migration.backup).toMatch(new RegExp(String.raw`marketdata\.db\.bak-\d{8}T\d{6}-v${SHIPPED}$`));
    expect(b.getMeta('keep')).toBe('me');

    // The backup is a real database at the OLD version, holding the old data.
    const bak = new DatabaseSync(b.migration.backup!);
    open.push(bak);
    expect(userVersion(bak)).toBe(SHIPPED);
    expect((bak.prepare("SELECT value FROM meta WHERE key = 'keep'").get() as { value: string }).value).toBe('me');
    expect(() => bak.prepare('SELECT * FROM things').get()).toThrow();
  });

  it('rolls a failing migration back and leaves the version alone', async () => {
    const a = await openStore();
    a.close();
    open.length = 0;
    const bad: Migration = {
      version: SHIPPED + 1,
      name: 'broken',
      up(db) {
        db.exec('CREATE TABLE half_done (id INTEGER)');
        db.exec('THIS IS NOT SQL');
      },
    };
    await expect(MarketDataStore.open(tmp.dir, 'production', [...MARKETDATA_MIGRATIONS, bad])).rejects.toThrow(`migration ${SHIPPED + 1} (broken) failed`);

    const db = new DatabaseSync(tmp.file('marketdata.db'));
    open.push(db);
    expect(userVersion(db)).toBe(SHIPPED);
    expect(() => db.prepare('SELECT * FROM half_done').get()).toThrow(); // rolled back
    // A backup was taken before the attempt, so the data is safe either way.
    expect((await files()).some((f) => f.includes('.bak-'))).toBe(true);
  });

  it('rolls back a failing migration in memory too, and leaves no transaction open', async () => {
    const db = new DatabaseSync(':memory:');
    open.push(db);
    const bad: Migration = { version: 2, name: 'broken', up: (d) => d.exec('THIS IS NOT SQL') };
    await expect(migrate(db, [MARKETDATA_MIGRATIONS[0]!, bad], { file: ':memory:' })).rejects.toThrow('migration 2 (broken) failed');
    expect(db.isTransaction).toBe(false);
    expect(userVersion(db)).toBe(1);
  });

  it("reports a migration's own error when SQLite has already rolled it back, not a rollback error", async () => {
    const db = new DatabaseSync(':memory:');
    open.push(db);
    const gone: Migration = {
      version: 2,
      name: 'rolled back already',
      up(d) {
        d.exec('ROLLBACK'); // as SQLite does by itself after a full disk or an I/O error
        throw new Error('disk is full');
      },
    };
    await expect(migrate(db, [MARKETDATA_MIGRATIONS[0]!, gone], { file: ':memory:' })).rejects.toThrow(
      'migration 2 (rolled back already) failed: disk is full',
    );
    expect(db.isTransaction).toBe(false);
    expect(userVersion(db)).toBe(1);
  });

  it('refuses a database from a newer build', async () => {
    const a = await openStore(withV2);
    a.close();
    open.length = 0;
    await expect(MarketDataStore.open(tmp.dir, 'production', MARKETDATA_MIGRATIONS)).rejects.toThrow(/newer than this build/);
  });

  it('rejects migrations that are not numbered 1..n', async () => {
    const db = new DatabaseSync(':memory:');
    open.push(db);
    const gap: Migration = { version: 3, name: 'gap', up: () => undefined };
    await expect(migrate(db, [MARKETDATA_MIGRATIONS[0]!, gap], { file: ':memory:' })).rejects.toThrow(/without gaps/);
  });

  it('keeps only the newest backups', async () => {
    const file = tmp.file('x.db');
    const db = new DatabaseSync(file);
    open.push(db);
    const make = (version: number): Migration => ({
      version,
      name: `m${version}`,
      up: (d) => d.exec(`CREATE TABLE t${version} (id INTEGER)`),
    });
    const chain: Migration[] = [make(1)];
    await migrate(db, chain, { file, keepBackups: 2 });
    for (let v = 2; v <= 5; v++) {
      chain.push(make(v));
      const when = new Date(Date.UTC(2026, 0, 1, 0, 0, v)); // distinct, increasing stamps
      await migrate(db, chain, { file, keepBackups: 2, now: () => when });
    }
    const baks = (await readdir(tmp.dir)).filter((f) => f.includes('.bak-')).sort();
    expect(baks).toHaveLength(2);
    expect(baks[0]).toContain('-v3');
    expect(baks[1]).toContain('-v4');
  });

  it('never deletes the backup it just took, even if told to keep none', async () => {
    const file = tmp.file('y.db');
    const db = new DatabaseSync(file);
    open.push(db);
    const m1: Migration = { version: 1, name: 'a', up: (d) => d.exec('CREATE TABLE a (id INTEGER)') };
    const m2: Migration = { version: 2, name: 'b', up: (d) => d.exec('CREATE TABLE b (id INTEGER)') };
    await migrate(db, [m1], { file });
    const r = await migrate(db, [m1, m2], { file, keepBackups: 0 });
    expect((await readdir(tmp.dir)).filter((f) => f.includes('.bak-'))).toEqual([path.basename(r.backup!)]);
  });

  it('never prunes the new backup, even when a leftover has a later stamp', async () => {
    const file = tmp.file('z.db');
    const db = new DatabaseSync(file);
    open.push(db);
    const m1: Migration = { version: 1, name: 'a', up: (d) => d.exec('CREATE TABLE a (id INTEGER)') };
    const m2: Migration = { version: 2, name: 'b', up: (d) => d.exec('CREATE TABLE b (id INTEGER)') };
    await migrate(db, [m1], { file });
    await writeFile(tmp.file('z.db.bak-20991231T000000-v1'), 'leftover from a clock that ran ahead');
    const r = await migrate(db, [m1, m2], { file, keepBackups: 1, now: () => new Date(Date.UTC(2026, 0, 1)) });
    const baks = (await readdir(tmp.dir)).filter((f) => f.includes('.bak-'));
    expect(baks).toEqual([path.basename(r.backup!)]); // the new one stays; the stale leftover goes
  });

  it('orders backups by version as a number, and leaves unrelated files alone', async () => {
    const file = tmp.file('w.db');
    const db = new DatabaseSync(file);
    open.push(db);
    const m1: Migration = { version: 1, name: 'a', up: (d) => d.exec('CREATE TABLE a (id INTEGER)') };
    const m2: Migration = { version: 2, name: 'b', up: (d) => d.exec('CREATE TABLE b (id INTEGER)') };
    await migrate(db, [m1], { file });
    for (const name of ['w.db.bak-20260101T000000-v9', 'w.db.bak-20260101T000000-v10', 'notes.txt', 'w.db.bak-weird']) {
      await writeFile(tmp.file(name), 'x');
    }
    await migrate(db, [m1, m2], { file, keepBackups: 2, now: () => new Date(Date.UTC(2026, 0, 2)) });
    const left = (await readdir(tmp.dir)).filter((f) => !f.endsWith('-wal') && !f.endsWith('-shm')).sort();
    expect(left).toContain('w.db.bak-20260101T000000-v10'); // v10 is newer than v9
    expect(left).not.toContain('w.db.bak-20260101T000000-v9');
    expect(left).toContain('notes.txt');
    expect(left).toContain('w.db.bak-weird');
  });

  it('does not back up an in-memory database', async () => {
    const db = new DatabaseSync(':memory:');
    open.push(db);
    const r = await migrate(db, MARKETDATA_MIGRATIONS, { file: ':memory:' });
    expect(r).toMatchObject({ from: 0, to: SHIPPED });
    expect(r.backup).toBeUndefined();
    expect(r.backupMs).toBeUndefined();
  });
});

describe('storage RPC', () => {
  async function wired() {
    const store = await openStore();
    const { port1, port2 } = new MessageChannel();
    serveStore(port1, store);
    const client = StorageClient.fromPort(port2);
    open.push({ close: () => (port1.close(), port2.close()) });
    return { store, client, port2 };
  }

  it('calls store methods and returns their results', async () => {
    const { client } = await wired();
    expect(await client.api.schemaVersion()).toBe(MARKETDATA_MIGRATIONS.length);
    expect(await client.api.getMeta('nope')).toBeNull();
    await client.api.setMeta('a', 'b');
    expect(await client.api.getMeta('a')).toBe('b');
    expect(await client.api.quickCheck()).toBe('ok');
  });

  it('handles many requests in flight and answers each correctly', async () => {
    const { client } = await wired();
    await Promise.all(Array.from({ length: 50 }, (_, i) => client.api.setMeta(`k${i}`, `v${i}`)));
    const got = await Promise.all(Array.from({ length: 50 }, (_, i) => client.api.getMeta(`k${i}`)));
    expect(got).toEqual(Array.from({ length: 50 }, (_, i) => `v${i}`));
  });

  it('turns a store error into a rejected promise', async () => {
    const { client } = await wired();
    // setMeta with a non-string value: SQLite rejects the bind.
    await expect(client.api.setMeta('k', { bad: true } as unknown as string)).rejects.toThrow();
    // ...and the worker keeps serving afterwards.
    expect(await client.api.schemaVersion()).toBe(MARKETDATA_MIGRATIONS.length);
  });

  it('refuses methods that are not on the list', async () => {
    const { port2 } = await wired();
    const reply = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      port2.on('message', (m: { id?: number; ok: boolean; error?: string }) => {
        if (m.id === 99) resolve(m);
      });
    });
    port2.postMessage({ id: 99, method: 'close', args: [] });
    const r = await reply;
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/unknown storage method/);
  });

  it('is not thenable, so awaiting the client cannot hang', async () => {
    const { client } = await wired();
    expect((client.api as unknown as { then?: unknown }).then).toBeUndefined();
    await expect(Promise.resolve(client.api)).resolves.toBe(client.api);
  });

  it('rejects calls after close', async () => {
    const { client } = await wired();
    await client.close();
    await expect(client.api.schemaVersion()).rejects.toThrow(/closed/);
  });
});
