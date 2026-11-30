/**
 * Schema v7: the index on the series each snapshot records, on a file as v6 made it with snapshot rows in it.
 * A backup first, every row kept, the index there and used, and a failure part-way leaves the file at v6.
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { migrate, userVersion } from './migrations';
import { MARKETDATA_MIGRATIONS, MarketDataStore, SNAPSHOTS_FOR_SERIES_SQL } from './store';

const tmp = useTempDir('improvedbroccoli-v7-');
const open: { close(): void }[] = [];
afterEach(async () => {
  while (open.length) {
    try {
      open.pop()!.close();
    } catch {
      /* closed by the test */
    }
  }
});

const LATEST = MARKETDATA_MIGRATIONS.at(-1)!.version;
const V6 = MARKETDATA_MIGRATIONS.slice(0, 6);
const NOW = 1_800_000_000;
const file = () => path.join(tmp.dir, 'marketdata.db');
const indexes = (db: DatabaseSync) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'distribution_snapshots'").all() as { name: string }[]).map((r) => r.name);
const countSnapshots = (db: DatabaseSync) => (db.prepare('SELECT COUNT(*) AS n FROM distribution_snapshots').get() as { n: number }).n;

const payload = (series: string, event: string) => JSON.stringify({ v: 1, eventTicker: event, seriesTicker: series });
/** Rows as v6 wrote them: a series' events, one that doesn't begin with its series, another series, a payload that isn't JSON, and another source. */
const ROWS: [string, number, string, string][] = [
  ['KXA-1', NOW, 'quotes', payload('KXA', 'KXA-1')],
  ['KXA', NOW + 100, 'quotes', payload('KXA', 'KXA')],
  ['EVA-30JAN', NOW + 200, 'quotes', payload('KXA', 'EVA-30JAN')],
  ['KXB-1', NOW + 300, 'quotes', payload('KXB', 'KXB-1')],
  ['KXA-2', NOW + 400, 'quotes', '{"seriesTi'],
  ['KXA-3', NOW + 500, 'percentiles', JSON.stringify({ seriesTicker: 'KXA' })],
  // Valid JSON the index expression must still cope with: no series at all, a series that isn't a string, and JSON that isn't an
  // object. Each gives the index a null or non-text key, and none may fail the build or be returned for any series.
  ['KXA-4', NOW + 600, 'quotes', JSON.stringify({ v: 1, eventTicker: 'KXA-4' })],
  ['KXA-5', NOW + 700, 'quotes', JSON.stringify({ v: 1, seriesTicker: null })],
  ['KXA-6', NOW + 800, 'quotes', JSON.stringify({ v: 1, seriesTicker: 7 })],
  ['KXA-7', NOW + 900, 'quotes', '"str"'],
  ['KXA-8', NOW + 1000, 'quotes', '[1,2]'],
];
/** The rows above that no series read may ever return. */
const NEVER_RETURNED = ['KXA-2', 'KXA-3', 'KXA-4', 'KXA-5', 'KXA-6', 'KXA-7', 'KXA-8'];

async function makeV6(): Promise<void> {
  const db = new DatabaseSync(file());
  db.exec('PRAGMA journal_mode = WAL');
  await migrate(db, V6, { file: file(), keepBackups: 1 });
  const insert = db.prepare('INSERT INTO distribution_snapshots (event_ticker, horizon_seconds, close_ts, source, taken_ts, payload) VALUES (?, 60, ?, ?, ?, ?)');
  for (const [event, closeTs, source, body] of ROWS) insert.run(event, closeTs, source, closeTs - 60, body);
  expect(userVersion(db)).toBe(6);
  expect(indexes(db)).not.toContain('distribution_snapshots_series');
  db.close();
}

describe('the v7 migration', () => {
  it('upgrades v6 with a backup first, keeps every snapshot row, and adds the series index', async () => {
    await makeV6();
    const s = await MarketDataStore.open(tmp.dir, 'production');
    open.push(s);
    expect(s.migration).toMatchObject({ from: 6, to: LATEST });
    expect(s.migration.backup).toMatch(/marketdata\.db\.bak-\d{8}T\d{6}-v6$/);
    expect(s.schemaVersion()).toBe(LATEST);

    const db = new DatabaseSync(file(), { readOnly: true });
    open.push(db);
    expect(indexes(db)).toContain('distribution_snapshots_series');
    expect(countSnapshots(db)).toBe(ROWS.length);
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${SNAPSHOTS_FOR_SERIES_SQL}`).all('KXA', 10) as { detail: string }[]).map((r) => r.detail);
    expect(plan.some((d) => /USING INDEX distribution_snapshots_series/.test(d))).toBe(true);

    // The rows made before the index are found through it, wherever the event ticker points; the bad and other-source ones are not.
    expect(s.snapshotsForSeries('KXA', 10).rows.map((r) => r.eventTicker)).toEqual(['EVA-30JAN', 'KXA', 'KXA-1']);
    expect(s.snapshotsForSeries('KXB', 10).rows.map((r) => r.eventTicker)).toEqual(['KXB-1']);
    // Whatever series is asked for, including ones the odd payloads might be mistaken for, none of them comes back.
    const returned = ['KXA', 'KXB', '7', 'null', 'str', ''].flatMap((series) => s.snapshotsForSeries(series, 100).rows.map((r) => r.eventTicker));
    for (const never of NEVER_RETURNED) expect(returned).not.toContain(never);
    expect(s.snapshotKeys()).toHaveLength(ROWS.length - 1); // the percentiles row is not a quotes row

    // The index was built over every row, the odd ones included, not only the rows with a series.
    const indexed = db.prepare('SELECT COUNT(*) AS n FROM distribution_snapshots INDEXED BY distribution_snapshots_series').get() as { n: number };
    expect(indexed.n).toBe(ROWS.length);

    // The backup is the v6 file as it was: its rows, and no index.
    const bak = new DatabaseSync(s.migration.backup!, { readOnly: true });
    open.push(bak);
    expect(userVersion(bak)).toBe(6);
    expect(countSnapshots(bak)).toBe(ROWS.length);
    expect(indexes(bak)).not.toContain('distribution_snapshots_series');
  });

  it('a failure part-way leaves the file at v6 without the index, and the next start gets there', async () => {
    await makeV6();
    const failing = MARKETDATA_MIGRATIONS.map((m) =>
      m.version === 7 ? { ...m, up: (db: DatabaseSync) => { m.up(db); throw new Error('disk full'); } } : m,
    );
    await expect(MarketDataStore.open(tmp.dir, 'production', failing)).rejects.toThrow(/migration 7 \(snapshot series index\) failed: disk full/);
    const db = new DatabaseSync(file());
    expect(userVersion(db)).toBe(6);
    expect(indexes(db)).not.toContain('distribution_snapshots_series');
    expect(countSnapshots(db)).toBe(ROWS.length);
    db.close();
    expect((await readdir(tmp.dir)).some((f) => /\.bak-\d{8}T\d{6}-v6$/.test(f))).toBe(true);
    const s = await MarketDataStore.open(tmp.dir, 'production');
    open.push(s);
    expect(s.schemaVersion()).toBe(LATEST);
  });

  it('a fresh file gets the index too', async () => {
    const s = await MarketDataStore.open(tmp.dir, 'production');
    open.push(s);
    expect(s.migration).toMatchObject({ from: 0, to: LATEST });
    const db = new DatabaseSync(file(), { readOnly: true });
    open.push(db);
    expect(indexes(db)).toContain('distribution_snapshots_series');
  });
});
