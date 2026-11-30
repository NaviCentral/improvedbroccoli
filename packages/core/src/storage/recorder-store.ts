/**
 * What the recorder keeps in `marketdata.db`: trades, order-book snapshots, and the spans during which a market was
 * actually being recorded (so everything outside them is a known gap). Plus retention and compaction.
 *
 * All times are whole seconds, like the candles; a trade also keeps Kalshi's time in milliseconds (from schema v6), beside its
 * second. Prices are integer units and counts are integers, never floats.
 */
import { gunzipSync, gzipSync } from 'node:zlib';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { transaction } from './catalog-store';
import { barEnd, barOpen, easternMidnightAtOrBefore, nextEasternMidnight, PERIODS, type Period } from '@improvedbroccoli/protocol';

export type SpanKind = 'trades' | 'book';
export type TakerSide = 'yes' | 'no';

export interface TradeRow {
  ticker: string;
  tradeId: string;
  /** When the trade happened (seconds), or when it was received if Kalshi gave no time. */
  ts: number;
  /** Kalshi's time of the trade in milliseconds (`ts_ms`), or null when it gave none (and for every trade stored before v6). */
  tsMs: number | null;
  /** YES price in units. */
  yesPrice: number;
  count: number;
  takerSide: TakerSide | null;
}

export interface BookLevel {
  price: number;
  qty: number;
}

export interface BookSnapshotRow {
  ticker: string;
  ts: number;
  /** YES bids, best (highest) first. */
  bids: BookLevel[];
  /** YES asks (the NO side in YES terms), best (lowest) first. */
  asks: BookLevel[];
}

export interface SpanRow {
  id: number;
  ticker: string;
  kind: SpanKind;
  startTs: number;
  /** Null while the span is still open. */
  endTs: number | null;
  lastSeenTs: number;
  endReason: string | null;
}

/** Why a span ended. `crash` means the next start found it still open and closed it at its last-seen time. */
export const SPAN_END_REASONS = [
  'unwatched', 'disconnect', 'resync', 'sleep', 'shutdown', 'crash', 'refused', 'restart', 'storage',
] as const;
export type SpanEndReason = (typeof SPAN_END_REASONS)[number];

const MAX_BATCH = 20_000;
const intOrThrow = (v: number, what: string): number => {
  if (!Number.isSafeInteger(v)) throw new RangeError(`${what} must be an integer`);
  return v;
};

// ---- Trades ----------------------------------------------------------------------

/** Stores trades; one that is already there (same market and trade id) is left alone. Returns how many were new. */
export function putTrades(db: DatabaseSync, rows: readonly TradeRow[]): number {
  if (rows.length > MAX_BATCH) throw new RangeError('too many trades in one call');
  const stmt = db.prepare(
    'INSERT OR IGNORE INTO trades (ticker, trade_id, ts, ts_ms, yes_price, count, taker_side) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  return transaction(db, () => {
    let added = 0;
    for (const r of rows) {
      const tsMs = r.tsMs === null ? null : intOrThrow(r.tsMs, 'ts_ms');
      const v: SQLInputValue[] = [r.ticker, r.tradeId, intOrThrow(r.ts, 'ts'), tsMs, intOrThrow(r.yesPrice, 'price'), intOrThrow(r.count, 'count'), r.takerSide];
      added += Number(stmt.run(...v).changes);
    }
    return added;
  });
}

/**
 * Trades with `lo <= ts <= hi`, oldest first, at most `limit`. Within a second they are in Kalshi's millisecond order (an old row
 * with no milliseconds counts as the start of its second), and a trade ID only breaks a tie: the IDs don't sort by time.
 */
export function getTrades(db: DatabaseSync, ticker: string, lo: number, hi: number, limit: number): TradeRow[] {
  const rows = db
    .prepare('SELECT ticker, trade_id, ts, ts_ms, yes_price, count, taker_side FROM trades WHERE ticker = ? AND ts BETWEEN ? AND ? ORDER BY ts, coalesce(ts_ms, ts * 1000), trade_id LIMIT ?')
    .all(ticker, lo, hi, Math.min(Math.max(1, Math.trunc(limit)), 100_000)) as Record<string, unknown>[];
  return rows.map((r) => ({
    ticker: r.ticker as string,
    tradeId: r.trade_id as string,
    ts: r.ts as number,
    tsMs: (r.ts_ms as number | null) ?? null,
    yesPrice: r.yes_price as number,
    count: r.count as number,
    takerSide: (r.taker_side as TakerSide | null) ?? null,
  }));
}

// ---- Book snapshots --------------------------------------------------------------

/** A snapshot is stored as gzipped JSON of the two sides as (price, size) pairs: compact, and readable with any tool. */
export function encodeBook(bids: readonly BookLevel[], asks: readonly BookLevel[]): Uint8Array {
  const pairs = (levels: readonly BookLevel[]): [number, number][] => levels.map((l) => [l.price, l.qty]);
  return gzipSync(Buffer.from(JSON.stringify({ b: pairs(bids), a: pairs(asks) }), 'utf8'));
}

export function decodeBook(blob: Uint8Array): { bids: BookLevel[]; asks: BookLevel[] } {
  const parsed = JSON.parse(gunzipSync(blob).toString('utf8')) as { b?: unknown; a?: unknown };
  const levels = (side: unknown): BookLevel[] => {
    if (!Array.isArray(side)) throw new Error('a stored book is damaged');
    return side.map((p) => {
      if (!Array.isArray(p) || !Number.isSafeInteger(p[0]) || !Number.isSafeInteger(p[1])) throw new Error('a stored book is damaged');
      return { price: p[0] as number, qty: p[1] as number };
    });
  };
  return { bids: levels(parsed.b), asks: levels(parsed.a) };
}

/** Stores snapshots; one already stored for the same market and second is replaced. */
export function putBookSnapshots(db: DatabaseSync, rows: readonly BookSnapshotRow[]): number {
  if (rows.length > MAX_BATCH) throw new RangeError('too many snapshots in one call');
  const stmt = db.prepare(
    'INSERT INTO book_snapshots (ticker, ts, levels) VALUES (?, ?, ?) ON CONFLICT(ticker, ts) DO UPDATE SET levels = excluded.levels',
  );
  return transaction(db, () => {
    for (const r of rows) stmt.run(r.ticker, intOrThrow(r.ts, 'ts'), encodeBook(r.bids, r.asks));
    return rows.length;
  });
}

/** Snapshots with `lo <= ts <= hi`, oldest first, at most `limit`. */
export function getBookSnapshots(db: DatabaseSync, ticker: string, lo: number, hi: number, limit: number): BookSnapshotRow[] {
  const rows = db
    .prepare('SELECT ticker, ts, levels FROM book_snapshots WHERE ticker = ? AND ts BETWEEN ? AND ? ORDER BY ts LIMIT ?')
    .all(ticker, lo, hi, Math.min(Math.max(1, Math.trunc(limit)), 10_000)) as Record<string, unknown>[];
  return rows.map((r) => ({ ticker: r.ticker as string, ts: r.ts as number, ...decodeBook(r.levels as Uint8Array) }));
}

// ---- Spans -----------------------------------------------------------------------

export interface SpanOpen {
  ticker: string;
  kind: SpanKind;
  ts: number;
}

/**
 * Opens spans and returns their ids, in order. A span already open for the same market and kind is closed first, where it was
 * last seen alive (reason `restart`: a retried call, say), so a market never has two open spans of one kind.
 */
export function openSpans(db: DatabaseSync, list: readonly SpanOpen[]): number[] {
  if (list.length > MAX_BATCH) throw new RangeError('too many spans in one call');
  const close = db.prepare(
    `UPDATE spans SET end_ts = MAX(start_ts, last_seen_ts), end_reason = 'restart' WHERE ticker = ? AND kind = ? AND end_ts IS NULL`,
  );
  const open = db.prepare('INSERT INTO spans (ticker, kind, start_ts, end_ts, last_seen_ts, end_reason) VALUES (?, ?, ?, NULL, ?, NULL)');
  return transaction(db, () =>
    list.map((s) => {
      const ts = intOrThrow(s.ts, 'ts');
      close.run(s.ticker, s.kind);
      return Number(open.run(s.ticker, s.kind, ts, ts).lastInsertRowid);
    }),
  );
}

/** Marks open spans as still alive at `ts`. Closed spans are left alone. */
export function touchSpans(db: DatabaseSync, ids: readonly number[], ts: number): void {
  const stmt = db.prepare('UPDATE spans SET last_seen_ts = MAX(last_seen_ts, ?) WHERE id = ? AND end_ts IS NULL');
  transaction(db, () => {
    for (const id of ids) stmt.run(intOrThrow(ts, 'ts'), id);
  });
}

export interface SpanClose {
  id: number;
  ts: number;
  reason: SpanEndReason;
}

/** Closes spans. An end before the start is raised to the start; an already-closed span is left alone. */
export function closeSpans(db: DatabaseSync, list: readonly SpanClose[]): void {
  const stmt = db.prepare('UPDATE spans SET end_ts = MAX(start_ts, ?), last_seen_ts = MAX(last_seen_ts, ?), end_reason = ? WHERE id = ? AND end_ts IS NULL');
  transaction(db, () => {
    for (const c of list) {
      if (!(SPAN_END_REASONS as readonly string[]).includes(c.reason)) throw new RangeError('unknown span end reason');
      stmt.run(intOrThrow(c.ts, 'ts'), c.ts, c.reason, c.id);
    }
  });
}

/** At a start: closes every span the last run left open, at the time it was last seen alive, with the reason `crash`. */
export function closeDanglingSpans(db: DatabaseSync): number {
  return Number(
    db.prepare(`UPDATE spans SET end_ts = MAX(start_ts, last_seen_ts), end_reason = 'crash' WHERE end_ts IS NULL`).run().changes,
  );
}

/** Spans of one market that overlap `[lo, hi]`, oldest first. An open span is reported with `endTs` null. */
export function getSpans(db: DatabaseSync, ticker: string, lo: number, hi: number): SpanRow[] {
  const rows = db
    .prepare(
      `SELECT id, ticker, kind, start_ts, end_ts, last_seen_ts, end_reason FROM spans
       WHERE ticker = ? AND start_ts <= ? AND COALESCE(end_ts, last_seen_ts) >= ? ORDER BY start_ts, id`,
    )
    .all(ticker, hi, lo) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: r.id as number,
    ticker: r.ticker as string,
    kind: r.kind as SpanKind,
    startTs: r.start_ts as number,
    endTs: (r.end_ts as number | null) ?? null,
    lastSeenTs: r.last_seen_ts as number,
    endReason: (r.end_reason as string | null) ?? null,
  }));
}

// ---- Retention and compaction ---------------------------------------

export interface RetentionPolicy {
  /** Trades older than this many seconds are deleted. */
  tradesSec: number;
  /** Book snapshots newer than this many seconds are all kept. */
  snapshotFullSec: number;
  /** Between `snapshotFullSec` and this, one snapshot per market per hour is kept; older ones are deleted. Equal to it, nothing is thinned. */
  snapshotThinSec: number;
}

/**
 * A watched instrument's trades and book snapshots are kept for a rolling 60 minutes, all of them, and nothing is thinned (decisions 18 and
 * 21, which replaced the carried 365 days of trades and 14 days of snapshots in full, thinned to 180). Past the hour, Kalshi's 1-minute candles
 * stand for the trades.
 */
export const DEFAULT_RETENTION: RetentionPolicy = { tradesSec: 3600, snapshotFullSec: 3600, snapshotThinSec: 3600 };

export interface RetentionResult {
  tradesDeleted: number;
  snapshotsThinned: number;
  snapshotsDeleted: number;
  spansDeleted: number;
  /** Set when nothing was done because the clock does not fit the data (see `runRetentionStep`). */
  skipped?: 'clock';
  /** True when this call hit its limit: call again (each call is short, so other writes can go between them). */
  more: boolean;
}

const DAY = 86_400;

/**
 * Nothing stored is newer than this many days before the clock: the clock may be wrong (set ahead), or the app has not recorded for
 * a month. Retention waits until something newer is recorded.
 */
const CLOCK_GUARD_DAYS = 30;
/** `meta` key: thinning of book snapshots is finished for everything older than this (Unix seconds, on an hour boundary). */
const THINNED_THROUGH = 'recorder.thinnedThrough';

/**
 * One bounded step of the retention policy: deletes at most `limit` rows in each of the simple categories, and thins ONE DAY of
 * snapshots (the oldest not yet done, remembered in `meta`), so a long clean-up is a series of short transactions and never
 * blocks the recorder's writes for long, however much has piled up.
 *
 * When the newest thing stored (before `knownBefore`, when given) is more than 30 days older than the clock, it keeps everything stored
 * before `knownBefore` (`skipped: 'clock'`): a clock set a month or more ahead would otherwise delete that data irreversibly. A smaller
 * error cannot be told from a pause. What was stored after `knownBefore` (this run's, stamped by the same clock) is still cleaned up, so
 * a run that starts after a long pause doesn't keep everything it records; without `knownBefore` nothing is deleted then.
 */
export function runRetentionStep(db: DatabaseSync, nowSec: number, policy: RetentionPolicy = DEFAULT_RETENTION, limit = 5000, knownBefore?: number): RetentionResult {
  const lim = Math.min(Math.max(1, Math.trunc(limit)), MAX_BATCH);
  const tradesCut = nowSec - policy.tradesSec;
  const fullCut = nowSec - policy.snapshotFullSec;
  const thinCut = nowSec - policy.snapshotThinSec;
  return transaction(db, () => {
    // The clock is judged by data that existed BEFORE `knownBefore` (the recorder passes the second it started): what this run has
    // recorded is stamped by the very clock under suspicion, so it must not vouch for it.
    const upTo = knownBefore ?? Number.MAX_SAFE_INTEGER;
    const newest = db
      .prepare(
        `SELECT MAX(m) AS newest FROM (
           SELECT MAX(ts) AS m FROM trades WHERE ts <= ?1
           UNION ALL SELECT MAX(ts) FROM book_snapshots WHERE ts <= ?1
           UNION ALL SELECT MAX(last_seen_ts) FROM spans WHERE last_seen_ts <= ?1)`,
      )
      .get(upTo) as { newest: number | null };
    if (newest.newest !== null && nowSec - newest.newest > CLOCK_GUARD_DAYS * DAY) {
      if (knownBefore === undefined) {
        return { tradesDeleted: 0, snapshotsThinned: 0, snapshotsDeleted: 0, spansDeleted: 0, skipped: 'clock', more: false };
      }
      // Only this run's rows (after `knownBefore`), and no thinning: what was stored before the start is kept.
      const t = Number(
        db.prepare('DELETE FROM trades WHERE rowid IN (SELECT rowid FROM trades WHERE ts < ? AND ts > ? LIMIT ?)').run(tradesCut, knownBefore, lim).changes,
      );
      const b = Number(
        db.prepare('DELETE FROM book_snapshots WHERE id IN (SELECT id FROM book_snapshots WHERE ts < ? AND ts > ? LIMIT ?)').run(thinCut, knownBefore, lim).changes,
      );
      const sp = Number(
        db
          .prepare(
            `DELETE FROM spans WHERE id IN (
               SELECT id FROM spans WHERE end_ts IS NOT NULL AND start_ts > ? AND end_ts < (CASE kind WHEN 'trades' THEN ? ELSE ? END) LIMIT ?)`,
          )
          .run(knownBefore, tradesCut, thinCut, lim).changes,
      );
      return { tradesDeleted: t, snapshotsThinned: 0, snapshotsDeleted: b, spansDeleted: sp, skipped: 'clock', more: t >= lim || b >= lim || sp >= lim };
    }
    const tradesDeleted = Number(
      db.prepare('DELETE FROM trades WHERE rowid IN (SELECT rowid FROM trades WHERE ts < ? LIMIT ?)').run(tradesCut, lim).changes,
    );
    // Older than the thin limit: gone.
    const snapshotsDeleted = Number(
      db.prepare('DELETE FROM book_snapshots WHERE id IN (SELECT id FROM book_snapshots WHERE ts < ? LIMIT ?)').run(thinCut, lim).changes,
    );
    // Between the two limits: keep the first snapshot of each market's hour, drop the rest. One day per step, from where the last
    // step stopped; the day's edges are on hour boundaries, so an hour is never split between two steps.
    const stored = db.prepare('SELECT value FROM meta WHERE key = ?').get(THINNED_THROUGH) as { value: string } | undefined;
    const limitEdge = Math.floor(fullCut / 3600) * 3600; // the hour that straddles the full-resolution limit waits until it is older
    // A cursor AHEAD of the limit means the clock was set forward when it was stored: what lies between the limit and the cursor was
    // not all thinned (snapshots recorded since are in there), so thinning starts over from the oldest. It is idempotent, and
    // days already thinned cost little. (Otherwise the cursor would suppress thinning until real time caught up with it.)
    const base = Math.floor(thinCut / 3600) * 3600;
    const storedCursor = stored ? Number(stored.value) || 0 : 0;
    const done = storedCursor > limitEdge ? base : Math.max(base, storedCursor);
    let snapshotsThinned = 0;
    let moreThinning = false;
    // Days with nothing in them are skipped over, so a fresh file (or a quiet stretch) costs one step, not one per day.
    const first = done < limitEdge
      ? (db.prepare('SELECT MIN(ts) AS first FROM book_snapshots WHERE ts >= ? AND ts < ?').get(done, limitEdge) as { first: number | null }).first
      : null;
    if (done < limitEdge && first === null) {
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(THINNED_THROUGH, String(limitEdge));
    } else if (first !== null) {
      const start = Math.floor(first / 3600) * 3600;
      const end = Math.min(start + DAY, limitEdge);
      snapshotsThinned = Number(
        db
          .prepare(
            `DELETE FROM book_snapshots WHERE id IN (
               SELECT id FROM (
                 SELECT id, ROW_NUMBER() OVER (PARTITION BY ticker, ts / 3600 ORDER BY ts) AS n
                 FROM book_snapshots WHERE ts >= ? AND ts < ?
               ) WHERE n > 1)`,
          )
          .run(start, end).changes,
      );
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(THINNED_THROUGH, String(end));
      moreThinning = end < limitEdge;
    }
    // Spans whose data is gone: a closed span that ended before the cut of its own kind.
    const spansDeleted = Number(
      db
        .prepare(
          `DELETE FROM spans WHERE id IN (
             SELECT id FROM spans WHERE end_ts IS NOT NULL AND end_ts < (CASE kind WHEN 'trades' THEN ? ELSE ? END) LIMIT ?)`,
        )
        .run(tradesCut, thinCut, lim).changes,
    );
    return {
      tradesDeleted,
      snapshotsThinned,
      snapshotsDeleted,
      spansDeleted,
      more: moreThinning || tradesDeleted >= lim || snapshotsDeleted >= lim || spansDeleted >= lim,
    };
  });
}

/** Folds the WAL back into the database file and truncates it. Returns whether it could (a reader may hold it back). */
export function checkpointWal(db: DatabaseSync): { complete: boolean; walPages: number } {
  const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number; log: number; checkpointed: number };
  return { complete: row.busy === 0, walPages: row.log };
}

export interface FileStats {
  /** The database file's size in bytes (pages in use plus free pages). */
  bytes: number;
  /** The part of it that is free pages (space deleted rows left, reused by later writes). */
  freeBytes: number;
}

export function fileStats(db: DatabaseSync): FileStats {
  const one = (pragma: string): number => Number((db.prepare(`PRAGMA ${pragma}`).get() as Record<string, number>)[pragma]);
  const pageSize = one('page_size');
  return { bytes: one('page_count') * pageSize, freeBytes: one('freelist_count') * pageSize };
}

// ---- The recorded band ------------------------------------------------------

/** One point of a market's recorded best bid and ask. A side that was empty is null. */
export interface BandRow {
  ts: number;
  bid: number | null;
  ask: number | null;
}

/** The most snapshots one band query reads (a month of one-minute snapshots is 43,200), and how many it reads at a time. */
export const BAND_MAX_ROWS = 60_000;
const BAND_PAGE = 2000;

/**
 * The best bid and ask of a market's stored book snapshots with `lo <= ts < hi`, one point per bar of `period` (the LAST snapshot
 * in it; bars open where the candles' do), oldest first. It reads from the newest snapshot back, in pages, and stops after `maxRows` snapshots: a longer stretch comes
 * back without its oldest part and `truncated` says so. A snapshot that cannot be decoded is left out. The snapshots of a slot that
 * already has its point are not decoded at all.
 */
export function getBand(db: DatabaseSync, ticker: string, lo: number, hi: number, period: Period, maxRows = BAND_MAX_ROWS): { points: BandRow[]; truncated: boolean } {
  if (!PERIODS.includes(period)) throw new RangeError('bad period');
  const page = db.prepare('SELECT ts, levels FROM book_snapshots WHERE ticker = ? AND ts >= ? AND ts < ? ORDER BY ts DESC LIMIT ?');
  const points: BandRow[] = [];
  let cursor = hi; // (ticker, ts) is unique, so "older than the last row read" never repeats a row
  let read = 0;
  let lastSlot: number | undefined;
  // The bar the rows being read are in: working out a bar costs several date-format calls for 2h-and-longer bars (about 15 microseconds a
  // row, up to a second for 60,000), so it is worked out once per bar and kept while rows fall in the stretch of time that maps to it.
  // That stretch is [open, end) for most bars, but for a daily bar it is the Eastern day: on a clock-change day the bar's open (the next
  // midnight less 24 hours) is an hour away from where the day begins, so the two are not the same.
  let bar: { lo: number; hi: number; open: number } | undefined;
  const slotOf = (ts: number): number => {
    if (!bar || ts < bar.lo || ts >= bar.hi) {
      const open = barOpen(ts, period);
      bar = period === 1440 ? { lo: easternMidnightAtOrBefore(ts), hi: nextEasternMidnight(ts), open } : { lo: open, hi: barEnd(open, period), open };
    }
    return bar.open;
  };
  while (read < maxRows) {
    const want = Math.min(BAND_PAGE, maxRows - read);
    const rows = page.all(ticker, lo, cursor, want) as { ts: number; levels: Uint8Array }[];
    for (const r of rows) {
      const slot = slotOf(r.ts); // the bar it belongs to: the candles' own cuts (Eastern midnight for 2h and longer)
      if (slot === lastSlot) continue; // an older snapshot of a slot that has its point
      lastSlot = slot;
      try {
        const book = decodeBook(r.levels);
        points.push({ ts: r.ts, bid: book.bids[0]?.price ?? null, ask: book.asks[0]?.price ?? null });
      } catch {
        lastSlot = undefined; // damaged: an older snapshot of the slot may give its point
      }
    }
    read += rows.length;
    if (rows.length < want) return { points: points.reverse(), truncated: false }; // nothing older
    cursor = rows[rows.length - 1]!.ts;
  }
  const more = page.all(ticker, lo, cursor, 1).length > 0;
  return { points: points.reverse(), truncated: more };
}
