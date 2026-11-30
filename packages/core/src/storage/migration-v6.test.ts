/**
 * Schema v6 (the track record and pricing fields), on files at v5 with a row in every table: a backup
 * first, every row kept, the new columns empty, the track record's table added (and never pruned), and the next catalog sync a
 * full one, which fills the new columns. A failure part-way leaves the file at v5, as it was.
 */
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CatalogSync, FULL_SYNC_MAX_AGE_SECONDS, GUARDED_RECHECK_SECONDS, META_FULL_SYNC_AT, META_FULL_SYNC_LOW, META_FULL_SYNC_SEEN, META_REFRESH_AT,
  type CatalogClient,
} from '../catalog-sync';
import { useTempDir } from '../test-support/temp-dir';
import { event as fixtureEvent, market as fixtureMarket, series as fixtureSeries } from '../kalshi/fixtures';
import type { KalshiEvent, Market, Series } from '../kalshi/types';
import { migrate, userVersion, type Migration } from './migrations';
import { DEFAULT_RETENTION, encodeBook } from './recorder-store';
import { describeMigration, migrationReport } from './rpc';
import { MARKETDATA_MIGRATIONS, MarketDataStore } from './store';
import { asyncApi } from './testing';

const tmp = useTempDir('improvedbroccoli-v6-');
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
const V5 = MARKETDATA_MIGRATIONS.slice(0, 5);
const NOW = 1_800_000_000;
/** The last full sync, an hour ago: without the migration the next run would be an incremental one. */
const LAST_FULL = NOW - 3600;
const DAY = 86_400;
const EVENT = 'KXV5-26JAN01';
const T50 = `${EVENT}-T50`;
const T60 = `${EVENT}-T60`;
const V5_TABLES = ['meta', 'series', 'events', 'markets', 'candles', 'candle_coverage', 'trades', 'book_snapshots', 'spans'] as const;
const file = () => path.join(tmp.dir, 'marketdata.db');

function raw(opts: { readOnly?: boolean; path?: string } = {}): DatabaseSync {
  const db = new DatabaseSync(opts.path ?? file(), { readOnly: opts.readOnly ?? false });
  open.push(db);
  return db;
}

const one = <T>(db: DatabaseSync, sql: string, ...params: (string | number)[]): T => db.prepare(sql).get(...params) as T;
const countsOf = (db: DatabaseSync): Record<string, number> =>
  Object.fromEntries(V5_TABLES.map((t) => [t, one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${t}`).n]));

/** A file exactly as the last release made it (v5), with rows in every table and a full sync on record. Returns its row counts. */
async function makeV5(meta: Record<string, string> = {}): Promise<Record<string, number>> {
  const db = new DatabaseSync(file());
  db.exec('PRAGMA journal_mode = WAL');
  await migrate(db, V5, { file: file(), keepBackups: 1 });
  const put = (sql: string, ...params: (string | number | null | Uint8Array)[]) => db.prepare(sql).run(...params);
  const allMeta = {
    k: 'v',
    [META_FULL_SYNC_AT]: String(LAST_FULL),
    [META_REFRESH_AT]: String(NOW - 600),
    [META_FULL_SYNC_SEEN]: '2',
    ...meta,
  };
  for (const [key, value] of Object.entries(allMeta)) put('INSERT INTO meta (key, value) VALUES (?, ?)', key, value);
  put(
    `INSERT INTO series (ticker, title, category, tags, frequency, fee_type, fee_multiplier, exchange_index, settlement_sources, last_updated_ts, synced_at)
     VALUES ('KXV5', 'A series', 'Economics', '["x"]', 'daily', 'quadratic', '0.07', 0, '[]', NULL, ?)`,
    LAST_FULL,
  );
  put(
    `INSERT INTO events (event_ticker, series_ticker, title, sub_title, category, exchange_index, mutually_exclusive, collateral_return_type,
                         strike_period, settlement_sources, last_updated_ts, synced_at)
     VALUES (?, 'KXV5', 'An event', 'On Jan 1', 'Economics', 0, 1, 'binary', '', '[]', NULL, ?)`,
    EVENT, LAST_FULL,
  );
  for (const [ticker, floor] of [[T50, '50'], [T60, '60']] as const) {
    put(
      `INSERT INTO markets (ticker, event_ticker, exchange_index, market_type, status, title, yes_sub_title, no_sub_title, rules_primary,
                           rules_secondary, floor_strike, price_ranges, yes_bid, volume_24h, synced_at)
       VALUES (?, ?, 0, 'binary', 'active', 'A market', 'Above', 'Below', 'Rules', '', ?, '[[0,10000,100]]', 4200, 900, ?)`,
      ticker, EVENT, floor, LAST_FULL,
    );
  }
  put(`INSERT INTO candles (ticker, period_minutes, end_ts, volume, open_interest, p_close) VALUES (?, 1, 60, 7, 3, 4200)`, T50);
  put(`INSERT INTO candle_coverage (ticker, period_minutes, lo, hi) VALUES (?, 1, 0, 60)`, T50);
  put(`INSERT INTO trades (ticker, trade_id, ts, yes_price, count, taker_side) VALUES (?, 't1', ?, 4200, 5, 'yes')`, T50, NOW - 60);
  put(`INSERT INTO book_snapshots (ticker, ts, levels) VALUES (?, ?, ?)`, T50, NOW - 60, encodeBook([{ price: 4100, qty: 5 }], [{ price: 4300, qty: 2 }]));
  put(`INSERT INTO spans (ticker, kind, start_ts, end_ts, last_seen_ts, end_reason) VALUES (?, 'trades', ?, ?, ?, 'shutdown')`, T50, NOW - 120, NOW - 30, NOW - 30);
  expect(userVersion(db)).toBe(5);
  const counts = countsOf(db);
  db.close();
  return counts;
}

async function writer(migrations?: readonly Migration[]): Promise<MarketDataStore> {
  const s = await MarketDataStore.open(tmp.dir, 'production', migrations);
  open.push(s);
  return s;
}

describe('the v6 migration', () => {
  it('upgrades v5 with a backup first, keeps every row, and leaves the new columns empty', async () => {
    const before = await makeV5();
    const s = await writer();
    expect(s.migration).toMatchObject({ from: 5, to: LATEST });
    expect(s.migration.backup).toMatch(/marketdata\.db\.bak-\d{8}T\d{6}-v5$/);
    expect(s.schemaVersion()).toBe(LATEST);

    const db = raw({ readOnly: true });
    // Every row is still there. In meta, the record of the last full sync is gone (see below), and the environment is added,
    // which the file's first open as a production file records.
    expect(countsOf(db)).toEqual({ ...before, meta: before.meta! - 1 + 1 });
    expect(one(db, "SELECT value FROM meta WHERE key = 'environment'")).toEqual({ value: 'production' });
    expect(one(db, 'SELECT COUNT(*) AS n FROM trades WHERE ts_ms IS NOT NULL')).toEqual({ n: 0 });
    expect(
      one(db, `SELECT COUNT(*) AS n FROM markets WHERE custom_strike IS NOT NULL OR functional_strike IS NOT NULL
               OR settlement_bounds_type IS NOT NULL OR expiration_value IS NOT NULL OR fee_waiver_expiration_ts IS NOT NULL`),
    ).toEqual({ n: 0 });
    expect(one(db, 'SELECT COUNT(*) AS n FROM events WHERE fee_type_override IS NOT NULL OR fee_multiplier_override IS NOT NULL')).toEqual({ n: 0 });

    // And the store reads the old rows as before, with the new fields null.
    const ctx = s.getMarketContext(T50)!;
    expect(ctx.market).toMatchObject({
      floorStrike: '50', yesBid: 4200, customStrike: null, functionalStrike: null, settlementBoundsType: null, expirationValue: null, feeWaiverExpirationTs: null,
    });
    expect(ctx.event).toMatchObject({ title: 'An event', feeTypeOverride: null, feeMultiplierOverride: null });
    expect(ctx.series?.feeMultiplier).toBe('0.07');
    expect(s.getTrades(T50, 0, 2e9, 10)).toEqual([{ ticker: T50, tradeId: 't1', ts: NOW - 60, tsMs: null, yesPrice: 4200, count: 5, takerSide: 'yes' }]);
    expect(s.getBookSnapshots(T50, 0, 2e9, 10)).toEqual([{ ticker: T50, ts: NOW - 60, bids: [{ price: 4100, qty: 5 }], asks: [{ price: 4300, qty: 2 }] }]);
    expect(s.getSpans(T50, 0, 2e9)).toMatchObject([{ kind: 'trades', endTs: NOW - 30, endReason: 'shutdown' }]);
    expect(s.getCandles(T50, 1, 0, 100)).toHaveLength(1);
    expect(s.getCoverage(T50, 1)).toEqual([{ lo: 0, hi: 60 }]);
    expect(s.getMeta('k')).toBe('v');
    expect(s.quickCheck()).toBe('ok');

    // The backup is the v5 file as it was, sync record included.
    const bak = raw({ readOnly: true, path: s.migration.backup! });
    expect(userVersion(bak)).toBe(5);
    expect(countsOf(bak)).toEqual(before);
    expect(one(bak, 'SELECT value FROM meta WHERE key = ?', META_FULL_SYNC_AT)).toEqual({ value: String(LAST_FULL) });
    expect(() => bak.prepare('SELECT ts_ms FROM trades').get()).toThrow();
  });

  it("reports the backup's size and the time it took, for the start's log line", async () => {
    await makeV5();
    const s = await writer();
    const size = (await stat(s.migration.backup!)).size;
    expect(size).toBeGreaterThan(0);
    expect(s.migration.backupBytes).toBe(size);
    expect(Number.isSafeInteger(s.migration.backupMs) && s.migration.backupMs! >= 0).toBe(true);
    const report = migrationReport(s.migration)!;
    // The whole migration took at least as long as the backup inside it.
    expect(Number.isSafeInteger(s.migration.migrateMs) && s.migration.migrateMs! >= s.migration.backupMs!).toBe(true);
    expect(report).toEqual({ from: 5, to: LATEST, backupBytes: size, backupMs: s.migration.backupMs, migrateMs: s.migration.migrateMs });
    const line = describeMigration(report);
    expect(line).toContain(`${(size / 1e6).toFixed(1)} MB`);
    expect(line).toContain(`in ${(s.migration.migrateMs! / 1000).toFixed(1)} s; backup`); // the whole migration's time, then the backup's
  });

  it("adds the track record's table: empty, one row per event, horizon, close and source, strict types", async () => {
    await makeV5();
    await writer();
    const db = raw();
    const columns = (db.prepare('PRAGMA table_info(distribution_snapshots)').all() as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(['id', 'event_ticker', 'horizon_seconds', 'close_ts', 'source', 'taken_ts', 'payload']);
    expect(one(db, 'SELECT COUNT(*) AS n FROM distribution_snapshots')).toEqual({ n: 0 });
    const insert = db.prepare('INSERT INTO distribution_snapshots (event_ticker, horizon_seconds, close_ts, source, taken_ts, payload) VALUES (?, ?, ?, ?, ?, ?)');
    // The payload's shape belongs to its source, and holds the strikes, so the row outlives the catalog's markets.
    const quotes = JSON.stringify({ markets: [{ ticker: T50, floor: '50', yesBid: 4100, yesAsk: 4300, last: 4200 }, { ticker: T60, floor: '60', yesBid: null, yesAsk: 1200, last: null }] });
    const percentiles = JSON.stringify({ percentiles: [{ p: 10, value: '48.2' }, { p: 90, value: '61.5' }] });
    insert.run(EVENT, 3600, NOW, 'quotes', NOW - 3600, quotes);
    expect(() => insert.run(EVENT, 3600, NOW, 'quotes', NOW - 3500, quotes)).toThrow(/UNIQUE/); // the same event, horizon, close and source
    insert.run(EVENT, 3600, NOW, 'percentiles', NOW - 3500, percentiles); // another source at the same horizon and close: a row of its own
    insert.run(EVENT, 3600, NOW + 600, 'quotes', NOW - 3000, quotes); // the close moved: a horizon of its own
    insert.run(EVENT, 0, NOW, 'quotes', NOW - 1, quotes); // 0: the last quote before the close
    expect(() => insert.run(EVENT, 'an hour', NOW, 'quotes', NOW, quotes)).toThrow(); // STRICT
    const missing = (without: string) => {
      const cols = ['event_ticker', 'horizon_seconds', 'close_ts', 'source', 'taken_ts', 'payload'].filter((c) => c !== without);
      const values: Record<string, string | number> = { event_ticker: EVENT, horizon_seconds: 60, close_ts: NOW, source: 'quotes', taken_ts: NOW, payload: '{}' };
      return () => db.prepare(`INSERT INTO distribution_snapshots (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => values[c]!));
    };
    for (const c of ['event_ticker', 'horizon_seconds', 'close_ts', 'source', 'taken_ts', 'payload']) expect(missing(c)).toThrow(/NOT NULL/);
    expect(one(db, 'SELECT COUNT(*) AS n FROM distribution_snapshots')).toEqual({ n: 4 });
    expect(one<{ payload: string }>(db, "SELECT payload FROM distribution_snapshots WHERE source = 'percentiles'").payload).toBe(percentiles);
  });

  it("the clean-up never prunes the track record, however old (it can't be fetched again)", async () => {
    await makeV5();
    const s = await writer();
    s.putTrades([{ ticker: T50, tradeId: 'old', ts: NOW - 400 * DAY, tsMs: null, yesPrice: 4000, count: 1, takerSide: null }]);
    const db = raw();
    db.prepare("INSERT INTO distribution_snapshots (event_ticker, horizon_seconds, close_ts, source, taken_ts, payload) VALUES (?, 0, ?, 'quotes', ?, ?)")
      .run(EVENT, NOW - 400 * DAY, NOW - 400 * DAY, '{}');
    let deleted = 0;
    for (let i = 0; i < 100; i++) {
      const r = s.runRetentionStep(NOW, DEFAULT_RETENTION);
      deleted += r.tradesDeleted;
      if (!r.more) break;
    }
    expect(deleted).toBe(1); // the clean-up ran: the year-old trade went
    expect(one(db, 'SELECT COUNT(*) AS n FROM distribution_snapshots')).toEqual({ n: 1 });
  });

  it('a failure part-way leaves the file at v5 with its data and its sync record, and the backup is there', async () => {
    const before = await makeV5();
    const failing = MARKETDATA_MIGRATIONS.map((m) =>
      m.version === 6 ? { ...m, up: (db: DatabaseSync) => { m.up(db); throw new Error('disk full'); } } : m,
    );
    await expect(MarketDataStore.open(tmp.dir, 'production', failing)).rejects.toThrow(/migration 6 \(track record and pricing fields\) failed: disk full/);
    const db = new DatabaseSync(file());
    expect(userVersion(db)).toBe(5);
    expect(countsOf(db)).toEqual(before);
    expect(one(db, 'SELECT value FROM meta WHERE key = ?', META_FULL_SYNC_AT)).toEqual({ value: String(LAST_FULL) }); // the delete was rolled back too
    expect(() => db.prepare('SELECT ts_ms FROM trades').get()).toThrow();
    expect(() => db.prepare('SELECT custom_strike FROM markets').get()).toThrow();
    expect(() => db.prepare('SELECT fee_type_override FROM events').get()).toThrow();
    expect(() => db.prepare('SELECT 1 FROM distribution_snapshots').get()).toThrow();
    db.close();
    expect((await readdir(tmp.dir)).some((f) => /\.bak-\d{8}T\d{6}-v5$/.test(f))).toBe(true);
    // And the next start, with the real migrations, gets there.
    const s = await writer();
    expect(s.schemaVersion()).toBe(LATEST);
    expect(s.getMeta(META_FULL_SYNC_AT)).toBeNull();
  });
});

// ---- The forced full resync ----------------------------------------------------------------------

/** The new fields, as the forced resync brings them. */
const FIELDS = {
  customStrike: null,
  functionalStrike: null,
  settlementBoundsType: 'default',
  expirationValue: null,
  feeWaiverExpirationTs: NOW + 30 * DAY,
};

/** A fake Kalshi that serves the v5 file's series, event and two markets, with the new fields filled. */
function kalshi(): CatalogClient & { calls: string[] } {
  const market = (ticker: string): Market => ({
    ...fixtureMarket({ ticker, event_ticker: EVENT, status: 'active' }),
    ...FIELDS,
    customStrike: ticker === T50 ? '{"Above":"50"}' : null,
  });
  const event: KalshiEvent = { ...fixtureEvent({ event_ticker: EVENT, series_ticker: 'KXV5' }), feeTypeOverride: 'quadratic', feeMultiplierOverride: '0.035' };
  const series: Series = fixtureSeries({ ticker: 'KXV5' });
  const calls: string[] = [];
  const pages = <T>(list: T[]) => (async function* () {
    if (list.length > 0) yield list;
  })();
  return {
    environment: 'production' as const,
    calls,
    seriesList: async () => (calls.push('seriesList'), [series]),
    events: (q = {}) => (calls.push(`events:${q.status}`), pages(q.status === 'open' ? [event] : [])),
    markets: (q = {}) => {
      calls.push(q.minUpdatedTs !== undefined ? 'markets:updated' : `markets:${q.status}`);
      return pages(q.status === 'open' ? [market(T50), market(T60)] : []);
    },
    event: async () => event,
    series: async () => series,
    market: async (t) => market(t),
    historicalMarket: async (t) => market(t),
  };
}

describe('the full catalog resync that v6 forces', () => {
  it('makes the next sync a full one, although the last was an hour ago, and keeps the other sync records', async () => {
    await makeV5();
    // At v5 the same file's next sync is an incremental one.
    const old = await writer(V5);
    expect(await new CatalogSync({ client: kalshi(), store: asyncApi(old), now: () => NOW }).nextKind()).toBe('incremental');
    old.close();
    const s = await writer();
    expect(s.getMeta(META_FULL_SYNC_AT)).toBeNull();
    expect(s.getMeta(META_REFRESH_AT)).toBe(String(NOW - 600)); // keeps a run's start after the last one's (a clock that stepped back)
    expect(s.getMeta(META_FULL_SYNC_SEEN)).toBe('2'); // the yardstick of the 80% guard
    expect(await new CatalogSync({ client: kalshi(), store: asyncApi(s), now: () => NOW }).nextKind()).toBe('full');
  });

  it('the forced run is full, completes, fills the new columns of the markets and events already held, and the next is incremental', async () => {
    await makeV5({ [META_FULL_SYNC_LOW]: '1' }); // an earlier run that was held back for seeing too few
    const s = await writer();
    const client = kalshi();
    const sync = new CatalogSync({ client, store: asyncApi(s), now: () => NOW });
    const r = await sync.run();
    expect(r).toMatchObject({ kind: 'full', markets: 2, guarded: false, stale: 0 });
    expect(client.calls).toContain('markets:open');
    expect(client.calls).not.toContain('markets:updated');
    expect(s.getMarketContext(T50)!.market).toMatchObject({ ...FIELDS, customStrike: '{"Above":"50"}' });
    expect(s.getMarketContext(T60)!.market).toMatchObject(FIELDS);
    expect(s.getMarketContext(T50)!.event).toMatchObject({ feeTypeOverride: 'quadratic', feeMultiplierOverride: '0.035' });
    expect(s.getMeta(META_FULL_SYNC_AT)).toBe(String(NOW));
    expect(await sync.nextKind()).toBe('incremental');
  });

  it('a forced run that sees far fewer markets than the last is still full and fills the columns; only the stale flags are held back', async () => {
    await makeV5({ [META_FULL_SYNC_SEEN]: '1000' });
    const s = await writer();
    const sync = new CatalogSync({ client: kalshi(), store: asyncApi(s), now: () => NOW });
    const r = await sync.run();
    expect(r).toMatchObject({ kind: 'full', guarded: true, stale: 0 });
    expect(s.getMarketContext(T50)!.market.customStrike).toBe('{"Above":"50"}');
    // The confirming full sync is due 6 hours on, as after any held-back run.
    expect(s.getMeta(META_FULL_SYNC_AT)).toBe(String(NOW - (FULL_SYNC_MAX_AGE_SECONDS - GUARDED_RECHECK_SECONDS)));
  });

  it('once a full sync has completed after the migration, a restart keeps its record and the next sync is incremental: the resync is not repeated', async () => {
    await makeV5();
    const first = await writer();
    expect(first.migration).toMatchObject({ from: 5, to: LATEST });
    const sync = new CatalogSync({ client: kalshi(), store: asyncApi(first), now: () => NOW });
    expect(await sync.nextKind()).toBe('full');
    expect(await sync.run()).toMatchObject({ kind: 'full', guarded: false });
    first.close();

    const second = await writer();
    expect(second.migration).toMatchObject({ from: LATEST, to: LATEST }); // nothing left to migrate
    expect(second.getMeta(META_FULL_SYNC_AT)).toBe(String(NOW)); // the marker the sync wrote survived the reopen
    expect(await new CatalogSync({ client: kalshi(), store: asyncApi(second), now: () => NOW + 60 }).nextKind()).toBe('incremental');
  });

  it('a forced run that fails part-way leaves the next one full too', async () => {
    await makeV5();
    const s = await writer();
    const client = kalshi();
    client.markets = () => (async function* (): AsyncGenerator<Market[]> {
      throw new Error('fetch failed');
    })();
    await expect(new CatalogSync({ client, store: asyncApi(s), now: () => NOW }).run()).rejects.toThrow(/fetch failed/);
    expect(s.getMeta(META_FULL_SYNC_AT)).toBeNull();
    expect(await new CatalogSync({ client: kalshi(), store: asyncApi(s), now: () => NOW + 60 }).nextKind()).toBe('full');
  });
});
