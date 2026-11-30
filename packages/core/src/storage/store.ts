/**
 * `marketdata.db`: instruments, candles, trades and other market data.
 *
 * This file is rebuildable from Kalshi except for what is recorded (depth, and from v6 the event ladder's track record), so
 * it uses `synchronous=NORMAL` for speed, and keeps just one migration backup (it is large). What is recorded
 * has no backup beyond the migration's, a copy of the file just before that migration ran, so nothing recorded later is in it. The ledger
 * goes in a database file of its own, which arrives with the ledger (docs/ledger.md).
 *
 * The file lives in the production data folder (`marketDataDir`) and records the environment it was made for, so a file that
 * records any other (a demo file brought in by the cut-over's import, say) is refused when it is opened (docs/stopping.md).
 *
 * `MarketDataStore` is synchronous and runs inside the storage worker thread;
 * the rest of the core reaches it through `StorageClient` (rpc.ts).
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Period, SeriesRef, WorkspaceEventRef } from '@improvedbroccoli/protocol';
import type { Candle, KalshiEvent, Market, Series } from '../kalshi/types';
import * as candles from './candle-store';
import * as catalog from './catalog-store';
import { transaction } from './catalog-store';
import * as recorder from './recorder-store';
import type { SnapshotKey, SnapshotRow } from '../track/snapshot-format';
import { migrate, userVersion, type Migration, type MigrateResult } from './migrations';
import type { Range } from './ranges';
import { META_ENVIRONMENT, type DataEnvironment } from './environment';

export type { CatalogStats, MarketContext, MarketHit } from './catalog-store';
export type { Range } from './ranges';
export type {
  BookSnapshotRow, FileStats, RetentionPolicy, RetentionResult, SpanClose, SpanOpen, SpanRow, TradeRow,
} from './recorder-store';

export const MARKETDATA_FILE = 'marketdata.db';

export { META_ENVIRONMENT, type DataEnvironment } from './environment';

/** Checks an environment, which may come over the worker boundary as plain data. */
export function checkEnvironment(value: unknown): DataEnvironment {
  if (value === 'production') return value;
  throw new Error('no data environment given (production)');
}

/** One environment's data folder, under the app's data folder: `<root>/production`. */
export function marketDataDir(root: string, environment: DataEnvironment): string {
  return path.join(root, checkEnvironment(environment));
}

/** The environment the file records, or null if it records none yet (a new file, before its first open finished). */
function recordedEnvironment(db: DatabaseSync): string | null {
  if (userVersion(db) < 1) return null; // no meta table yet
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(META_ENVIRONMENT) as { value: string } | undefined;
  return row ? row.value : null;
}

/**
 * The words that end the environment-mismatch error's message. An error crosses the worker boundary as text only, so this stable
 * phrase is the marker the core's storage wiring looks for (storage-wiring.ts); the message is built from it, so the two cannot drift.
 */
export const ENVIRONMENT_MISMATCH = 'each environment keeps its own data folder';

function otherEnvironment(found: string, wanted: DataEnvironment): Error {
  const named = found === 'demo' ? found : 'an unknown environment';
  return new Error(`this market-data file is for ${named}, not ${wanted}: ${ENVIRONMENT_MISMATCH}`);
}

/**
 * `marketdata.db` is large, so only the newest migration backup is kept. Most of it can be fetched again from Kalshi; what
 * is recorded (depth, and from v6 the track record) cannot, and has no backup beyond the migration's: that backup is a copy of the file as it was just before that migration ran, so it holds whatever was recorded by then and nothing recorded afterwards.
 */
const BACKUPS_TO_KEEP = 1;

/** Append new migrations to the end; never edit one that has shipped. */
export const MARKETDATA_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'meta',
    up(db) {
      db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
    },
  },
  {
    version: 2,
    name: 'catalog',
    up(db) {
      db.exec(`
        CREATE TABLE series (
          ticker TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, tags TEXT NOT NULL,
          frequency TEXT NOT NULL, fee_type TEXT NOT NULL, fee_multiplier TEXT NOT NULL,
          exchange_index INTEGER NOT NULL, settlement_sources TEXT NOT NULL,
          last_updated_ts INTEGER, synced_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE events (
          event_ticker TEXT PRIMARY KEY, series_ticker TEXT NOT NULL, title TEXT NOT NULL, sub_title TEXT NOT NULL,
          category TEXT NOT NULL, exchange_index INTEGER NOT NULL, mutually_exclusive INTEGER NOT NULL,
          collateral_return_type TEXT NOT NULL, strike_period TEXT NOT NULL, settlement_sources TEXT NOT NULL,
          last_updated_ts INTEGER, synced_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX events_series ON events (series_ticker);
        CREATE TABLE markets (
          ticker TEXT PRIMARY KEY, event_ticker TEXT NOT NULL, exchange_index INTEGER NOT NULL,
          market_type TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL,
          yes_sub_title TEXT NOT NULL, no_sub_title TEXT NOT NULL,
          rules_primary TEXT NOT NULL, rules_secondary TEXT NOT NULL,
          created_ts INTEGER, open_ts INTEGER, close_ts INTEGER, expiration_ts INTEGER,
          expected_expiration_ts INTEGER, settlement_ts INTEGER, updated_ts INTEGER,
          strike_type TEXT, floor_strike TEXT, cap_strike TEXT, price_level_structure TEXT,
          price_ranges TEXT NOT NULL, result TEXT, settlement_value INTEGER, notional_value INTEGER,
          yes_bid INTEGER, yes_ask INTEGER, no_bid INTEGER, no_ask INTEGER, last_price INTEGER,
          volume INTEGER, volume_24h INTEGER, open_interest INTEGER, yes_bid_size INTEGER, yes_ask_size INTEGER,
          synced_at INTEGER NOT NULL, stale INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE INDEX markets_event ON markets (event_ticker);
        CREATE INDEX markets_status ON markets (status);
      `);
    },
  },
  {
    version: 3,
    name: 'candles',
    up(db) {
      db.exec(`
        CREATE TABLE candles (
          ticker TEXT NOT NULL, period_minutes INTEGER NOT NULL, end_ts INTEGER NOT NULL,
          p_open INTEGER, p_high INTEGER, p_low INTEGER, p_close INTEGER, p_mean INTEGER, p_prev INTEGER,
          bid_open INTEGER, bid_high INTEGER, bid_low INTEGER, bid_close INTEGER,
          ask_open INTEGER, ask_high INTEGER, ask_low INTEGER, ask_close INTEGER,
          volume INTEGER NOT NULL, open_interest INTEGER NOT NULL,
          PRIMARY KEY (ticker, period_minutes, end_ts)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE candle_coverage (
          ticker TEXT NOT NULL, period_minutes INTEGER NOT NULL, lo INTEGER NOT NULL, hi INTEGER NOT NULL,
          PRIMARY KEY (ticker, period_minutes, lo)
        ) STRICT, WITHOUT ROWID;
      `);
    },
  },
  {
    // The recorder: trades, order-book snapshots, and the spans during which a market was being recorded.
    // Additive only: nothing that exists is touched.
    version: 4,
    name: 'recorder',
    up(db) {
      db.exec(`
        CREATE TABLE trades (
          ticker TEXT NOT NULL, trade_id TEXT NOT NULL, ts INTEGER NOT NULL,
          yes_price INTEGER NOT NULL, count INTEGER NOT NULL, taker_side TEXT,
          PRIMARY KEY (ticker, trade_id)
        ) STRICT;
        CREATE INDEX trades_time ON trades (ticker, ts);
        CREATE INDEX trades_age ON trades (ts);
        CREATE TABLE book_snapshots (
          id INTEGER PRIMARY KEY, ticker TEXT NOT NULL, ts INTEGER NOT NULL, levels BLOB NOT NULL,
          UNIQUE (ticker, ts)
        ) STRICT;
        CREATE INDEX book_snapshots_age ON book_snapshots (ts);
        CREATE TABLE spans (
          id INTEGER PRIMARY KEY, ticker TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('trades', 'book')),
          start_ts INTEGER NOT NULL, end_ts INTEGER, last_seen_ts INTEGER NOT NULL, end_reason TEXT
        ) STRICT;
        CREATE INDEX spans_market ON spans (ticker, kind, start_ts);
        CREATE INDEX spans_open ON spans (end_ts) WHERE end_ts IS NULL;
      `);
    },
  },
  {
    // The markets browser: its queries narrow by status (and by closing window) through these two indexes instead of reading
    // the whole table. The sort itself is still a separate step over the rows that match (the browser's order is by volume or closing
    // time with the ticker as tie-break, which these indexes do not provide). Additive only: two indexes.
    version: 5,
    name: 'browse indexes',
    up(db) {
      db.exec(`
        CREATE INDEX markets_status_volume ON markets (status, volume_24h);
        CREATE INDEX markets_status_close ON markets (status, close_ts);
      `);
    },
  },
  {
    // What the track record and pricing need, in one go. Additive only: new columns and a new table, no table rebuilt, no foreign key.
    //  - trades: Kalshi's time in milliseconds. `ts` stays whole seconds (retention, spans and the band use it); old rows keep NULL.
    //  - markets and events: the fields pricing needs. Strikes and fee multipliers are plain decimal text (kalshi/decimal.ts).
    //  - distribution_snapshots: the event ladder's forward-only track record, one row per event,
    //    horizon, close and source. The source says where the numbers came from ('quotes': improvedbroccoli's own reading of the live quotes;
    //    'percentiles': Kalshi's percentile endpoint), and the payload is JSON whose shape depends on it, with each market's strikes
    //    inside, so a record survives the catalog dropping a settled market. It can't be fetched again, so it is never pruned: the
    //    clean-up (`runRetentionStep`) leaves it alone. The store methods that write and read it are under "The track record's
    //    snapshots" below.
    //  - the record of the last full catalog sync is deleted (the key is `META_FULL_SYNC_AT` in catalog-sync.ts), so the next sync
    //    is a full one: an incremental one returns only the markets changed since the last run, and the new columns would stay
    //    empty for up to 7 days.
    version: 6,
    name: 'track record and pricing fields',
    up(db) {
      db.exec(`
        ALTER TABLE trades ADD COLUMN ts_ms INTEGER;
        ALTER TABLE markets ADD COLUMN custom_strike TEXT;
        ALTER TABLE markets ADD COLUMN functional_strike TEXT;
        ALTER TABLE markets ADD COLUMN settlement_bounds_type TEXT;
        ALTER TABLE markets ADD COLUMN expiration_value TEXT;
        ALTER TABLE markets ADD COLUMN fee_waiver_expiration_ts INTEGER;
        ALTER TABLE events ADD COLUMN fee_type_override TEXT;
        ALTER TABLE events ADD COLUMN fee_multiplier_override TEXT;
        CREATE TABLE distribution_snapshots (
          id INTEGER PRIMARY KEY,
          event_ticker TEXT NOT NULL,
          horizon_seconds INTEGER NOT NULL, -- seconds before close; 0 = the last quote before close
          close_ts INTEGER NOT NULL,        -- the close the horizon was measured from (a close can move)
          source TEXT NOT NULL,             -- where the numbers came from: 'quotes' (improvedbroccoli's reading of the live quotes) or 'percentiles' (Kalshi's endpoint)
          taken_ts INTEGER NOT NULL,        -- when the numbers were read, Unix seconds
          payload TEXT NOT NULL,            -- JSON whose shape depends on the source, with each market's strikes inside
          UNIQUE (event_ticker, horizon_seconds, close_ts, source)
        ) STRICT;
        DELETE FROM meta WHERE key = 'catalog.full_sync_at';
      `);
    },
  },
  {
    // The track record's series lookup. A snapshot's series is only inside its payload, and the event ticker
    // can't stand in for it: about 3% of Kalshi's events don't begin with their series ticker and a dash (a one-off series whose
    // event ticker is the series ticker, or drops its `KX`). So the series is indexed through the same expression that
    // `snapshotsForSeries` filters on (`SNAPSHOT_SERIES_EXPR` in this file; the text must stay the same in both places, or SQLite
    // won't use the index, and a test checks the query plan). The index also carries the order the query asks for (close, then
    // horizon; the row id is added to every index entry), so a limited read stops early instead of sorting a whole series. Additive
    // only: one index, built over the rows already there (the guard reads a payload that isn't JSON as no series, not as an error).
    version: 7,
    name: 'snapshot series index',
    up(db) {
      db.exec(`
        CREATE INDEX distribution_snapshots_series ON distribution_snapshots (
          (CASE WHEN json_valid(payload) THEN json_extract(payload, '$.seriesTicker') END), close_ts, horizon_seconds
        );
      `);
    },
  },
];

/**
 * The series a snapshot records, read from its payload. The CASE reads the payload only when it is valid JSON, so a damaged one
 * can't fail the query (CASE is evaluated in order, an AND is not promised to be). This text is the one migration 7's index is
 * built on; change it only together with a new migration.
 */
const SNAPSHOT_SERIES_EXPR = "CASE WHEN json_valid(payload) THEN json_extract(payload, '$.seriesTicker') END";
/** `snapshotsForSeries`' query (series, then the limit), kept here so a test can ask SQLite for its plan and see the index used. */
export const SNAPSHOTS_FOR_SERIES_SQL = `SELECT event_ticker, horizon_seconds, close_ts, source, taken_ts, payload FROM distribution_snapshots
         WHERE source = 'quotes' AND ${SNAPSHOT_SERIES_EXPR} = ?
         ORDER BY close_ts DESC, horizon_seconds DESC, id DESC LIMIT ?`;

interface SnapshotDbRow {
  event_ticker: string;
  horizon_seconds: number;
  close_ts: number;
  source: string;
  taken_ts: number;
  payload: string;
}
const toSnapshotRow = (r: SnapshotDbRow): SnapshotRow => ({
  eventTicker: r.event_ticker,
  horizonSec: r.horizon_seconds,
  closeTs: r.close_ts,
  source: 'quotes',
  takenTs: r.taken_ts,
  payload: r.payload,
});

export class MarketDataStore {
  private constructor(
    private readonly db: DatabaseSync,
    readonly migration: MigrateResult,
  ) {}

  /**
   * Opens (creating if needed) `<dataDir>/marketdata.db` for `environment`, then migrates it. A file that records the other
   * environment is refused before it's migrated or written to, and before its journal mode is set. A file that records none
   * is given this one, whatever it holds: a new file, or one whose first open stopped before the record was written (a
   * migration failed, or the app stopped), which this store only ever makes in this environment's own folder. The record is
   * written only if absent and then read back, so a second opener of the same folder can't slip in another. Pass
   * `migrations` only in tests.
   */
  static async open(
    dataDir: string,
    environment: DataEnvironment,
    migrations: readonly Migration[] = MARKETDATA_MIGRATIONS,
  ): Promise<MarketDataStore> {
    const wanted = checkEnvironment(environment);
    await mkdir(dataDir, { recursive: true });
    const file = path.join(dataDir, MARKETDATA_FILE);
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const before = recordedEnvironment(db);
      if (before !== null && before !== wanted) throw otherEnvironment(before, wanted);
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = NORMAL');
      db.exec('PRAGMA foreign_keys = ON');
      const migration = await migrate(db, migrations, { file, keepBackups: BACKUPS_TO_KEEP });
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING').run(META_ENVIRONMENT, wanted);
      const recorded = recordedEnvironment(db);
      if (recorded !== wanted) throw otherEnvironment(recorded ?? 'none', wanted);
      return new MarketDataStore(db, migration);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  /**
   * The READER: a read-only connection to a database the writer has already migrated. It never migrates
   * and refuses a file whose version is not the one this build expects, so it cannot read a half-made schema. It also refuses
   * a file that doesn't record `environment` (the writer, which records it, opens the file first).
   */
  static async openReader(
    dataDir: string,
    environment: DataEnvironment,
    migrations: readonly Migration[] = MARKETDATA_MIGRATIONS,
  ): Promise<MarketDataStore> {
    const wanted = checkEnvironment(environment);
    const file = path.join(dataDir, MARKETDATA_FILE);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const version = userVersion(db);
      if (version !== migrations.length) {
        throw new Error(`the reader found schema v${version}, expected v${migrations.length} (the writer has not migrated it yet)`);
      }
      const found = recordedEnvironment(db);
      if (found === null) throw new Error('the reader found no environment recorded (the writer has not opened it yet)');
      if (found !== wanted) throw otherEnvironment(found, wanted);
      return new MarketDataStore(db, { from: version, to: version });
    } catch (err) {
      db.close();
      throw err;
    }
  }

  schemaVersion(): number {
    return userVersion(this.db);
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    if (key === META_ENVIRONMENT) throw new Error('the environment is recorded only when the file is first opened');
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  /** SQLite's quick integrity check: `"ok"` when the file is sound. */
  quickCheck(): string {
    const row = this.db.prepare('PRAGMA quick_check').get() as { quick_check: string };
    return row.quick_check;
  }

  // ---- Catalog ---------------------------------------------------------

  upsertSeries(list: Series[], syncedAt: number): number {
    return catalog.upsertSeries(this.db, list, syncedAt);
  }

  upsertEvents(list: KalshiEvent[], syncedAt: number): number {
    return catalog.upsertEvents(this.db, list, syncedAt);
  }

  upsertMarkets(list: Market[], syncedAt: number): number {
    return catalog.upsertMarkets(this.db, list, syncedAt);
  }

  getMarketContext(ticker: string): catalog.MarketContext | null {
    return catalog.getMarketContext(this.db, ticker);
  }

  searchMarkets(text: string, limit: number): catalog.MarketHit[] {
    return catalog.searchMarkets(this.db, text, limit);
  }

  seriesRef(text: string): SeriesRef | null {
    return catalog.seriesRef(this.db, text);
  }

  seriesOpenEvents(seriesTicker: string): { known: boolean; events: WorkspaceEventRef[] } {
    return catalog.seriesOpenEvents(this.db, seriesTicker);
  }

  /** A page of the markets that match a browse query. */
  browseMarkets(query: catalog.BrowseQuery, nowSec: number): { rows: catalog.MarketRow[]; hasMore: boolean } {
    return catalog.browseMarkets(this.db, query, nowSec);
  }

  catalogCategories(): string[] {
    return catalog.catalogCategories(this.db);
  }

  /** The catalog's rows for these markets, in the order asked. */
  marketRows(tickers: string[]): catalog.MarketRow[] {
    return catalog.marketRows(this.db, tickers);
  }

  catalogStats(): catalog.CatalogStats {
    return catalog.catalogStats(this.db);
  }

  markUnseen(before: number): number {
    return catalog.markUnseen(this.db, before);
  }

  missingEventTickers(limit: number, exclude: string[] = []): string[] {
    return catalog.missingEventTickers(this.db, limit, exclude);
  }

  missingSeriesTickers(limit: number, exclude: string[] = []): string[] {
    return catalog.missingSeriesTickers(this.db, limit, exclude);
  }

  staleTickers(limit: number, exclude: string[] = []): string[] {
    return catalog.staleTickers(this.db, limit, exclude);
  }

  existingTickers(tickers: string[]): string[] {
    return catalog.existingTickers(this.db, tickers);
  }

  // ---- Candles ---------------------------------------------------------------

  /** Stores candles and, in the same transaction, records the end-stamp range `covered` as fetched. */
  putCandles(ticker: string, periodMinutes: number, list: Candle[], covered?: Range): void {
    candles.putCandles(this.db, ticker, periodMinutes, list, covered);
  }

  /** Candles whose END stamp lies in `[lo, hi]`, oldest first. */
  getCandles(ticker: string, periodMinutes: number, lo: number, hi: number): Candle[] {
    return candles.getCandles(this.db, ticker, periodMinutes, lo, hi);
  }

  getCoverage(ticker: string, periodMinutes: number): Range[] {
    return candles.getCoverage(this.db, ticker, periodMinutes);
  }

  /** Bars of a derived timeframe (5m, 15m, 30m, 2h, 4h, 6h, 12h) with open times in `[fromTs, toTs)`, built from the stored source bars. */
  getDerivedCandles(ticker: string, periodMinutes: Period, fromTs: number, toTs: number): Candle[] {
    return candles.getDerivedCandles(this.db, ticker, periodMinutes, fromTs, toTs);
  }

  // ---- The recorder -----------------------------------------------------

  /** Stores trades (already-stored ones are ignored). Returns how many were new. */
  putTrades(rows: recorder.TradeRow[]): number {
    return recorder.putTrades(this.db, rows);
  }

  getTrades(ticker: string, lo: number, hi: number, limit: number): recorder.TradeRow[] {
    return recorder.getTrades(this.db, ticker, lo, hi, limit);
  }

  putBookSnapshots(rows: recorder.BookSnapshotRow[]): number {
    return recorder.putBookSnapshots(this.db, rows);
  }

  getBookSnapshots(ticker: string, lo: number, hi: number, limit: number): recorder.BookSnapshotRow[] {
    return recorder.getBookSnapshots(this.db, ticker, lo, hi, limit);
  }

  /** The recorded best bid and ask of a market, one point per period slot. */
  getBand(ticker: string, lo: number, hi: number, periodMinutes: Period): { points: recorder.BandRow[]; truncated: boolean } {
    return recorder.getBand(this.db, ticker, lo, hi, periodMinutes);
  }

  openSpans(list: recorder.SpanOpen[]): number[] {
    return recorder.openSpans(this.db, list);
  }

  touchSpans(ids: number[], ts: number): void {
    recorder.touchSpans(this.db, ids, ts);
  }

  // ---- The track record's snapshots ------------------------------------------------------
  // The table is never pruned (`runRetentionStep` leaves it alone): a snapshot can't be fetched again. Only the source `quotes`
  // exists, so every read below asks for it, and a row of another source (the table allows 'percentiles') is not touched.

  /** Adds snapshots in one transaction, ignoring any whose key is already there. Returns how many were new. */
  insertSnapshots(rows: SnapshotRow[]): number {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO distribution_snapshots (event_ticker, horizon_seconds, close_ts, source, taken_ts, payload)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    return transaction(this.db, () => {
      let added = 0;
      for (const r of rows) added += Number(insert.run(r.eventTicker, r.horizonSec, r.closeTs, r.source, r.takenTs, r.payload).changes);
      return added;
    });
  }

  /**
   * A series' snapshots, newest close first and, within a close, the larger horizon first; at most `limit` of them, and
   * `truncated` says there were more.
   *
   * The series is read out of the payload because the table has no column for it, through the expression migration 7 indexes
   * (`SNAPSHOT_SERIES_EXPR`), so the read goes straight to that series' rows, newest close first. The event ticker is not used: a
   * few events' tickers don't begin with their series (a one-off series such as `KXFOO` / `KXFOO`, or `KXEVSHARE` / `EVSHARE-30JAN`),
   * and a range on it would hide their snapshots. A payload that is not valid JSON has no series and is never matched.
   */
  snapshotsForSeries(seriesTicker: string, limit: number): { rows: SnapshotRow[]; truncated: boolean } {
    const cap = Math.max(0, Math.floor(limit));
    const found = this.db
      .prepare(SNAPSHOTS_FOR_SERIES_SQL)
      .all(seriesTicker, cap + 1) as unknown as SnapshotDbRow[];
    return { rows: found.slice(0, cap).map(toSnapshotRow), truncated: found.length > cap };
  }

  /** Every snapshot's key, for the file's reconciliation at start. */
  snapshotKeys(): SnapshotKey[] {
    const found = this.db
      .prepare("SELECT event_ticker, horizon_seconds, close_ts FROM distribution_snapshots WHERE source = 'quotes' ORDER BY id")
      .all() as { event_ticker: string; horizon_seconds: number; close_ts: number }[];
    return found.map((r) => ({ eventTicker: r.event_ticker, horizonSec: r.horizon_seconds, closeTs: r.close_ts, source: 'quotes' as const }));
  }

  /** The rows for these keys, in the order asked; a key with no row gives none. */
  snapshotRows(keys: SnapshotKey[]): SnapshotRow[] {
    const one = this.db.prepare(
      `SELECT event_ticker, horizon_seconds, close_ts, source, taken_ts, payload FROM distribution_snapshots
       WHERE event_ticker = ? AND horizon_seconds = ? AND close_ts = ? AND source = 'quotes'`,
    );
    const out: SnapshotRow[] = [];
    for (const k of keys) {
      const r = one.get(k.eventTicker, k.horizonSec, k.closeTs) as SnapshotDbRow | undefined;
      if (r) out.push(toSnapshotRow(r));
    }
    return out;
  }

  closeSpans(list: recorder.SpanClose[]): void {
    recorder.closeSpans(this.db, list);
  }

  /** At a start: closes the spans the last run left open (reason `crash`). Returns how many. */
  closeDanglingSpans(): number {
    return recorder.closeDanglingSpans(this.db);
  }

  getSpans(ticker: string, lo: number, hi: number): recorder.SpanRow[] {
    return recorder.getSpans(this.db, ticker, lo, hi);
  }

  /** One bounded step of retention; call again while `more` is true. */
  runRetentionStep(nowSec: number, policy?: recorder.RetentionPolicy, limit?: number, knownBefore?: number): recorder.RetentionResult {
    return recorder.runRetentionStep(this.db, nowSec, policy, limit, knownBefore);
  }

  checkpointWal(): { complete: boolean; walPages: number } {
    return recorder.checkpointWal(this.db);
  }

  fileStats(): recorder.FileStats {
    return recorder.fileStats(this.db);
  }

  close(): void {
    this.db.close();
  }
}
