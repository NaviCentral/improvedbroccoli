/**
 * The catalog tables in `marketdata.db`: series, events and markets.
 *
 * Columns only: Kalshi's raw JSON isn't kept, so a field not mapped here is
 * dropped, and mapping a new one means a migration plus a resync. Nothing here
 * ever deletes a market; a completed full sync flags unseen ones stale instead.
 */
import { MAX_BROWSE_LIMIT, MAX_BROWSE_OFFSET, MAX_SERIES_SEEN, isTicker, type BrowseClosing, type BrowseSort, type BrowseStatus, type MarketRow, type SeriesRef, type WorkspaceEventRef } from '@improvedbroccoli/protocol';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { KalshiEvent, Market, PriceRange, Series } from '../kalshi/types';

/** Response statuses for a market that has settled (`finalized`); its record is final. */
export const SETTLED_STATUSES = ['finalized', 'settled'] as const;
/** Response statuses for a market that hasn't opened yet. The catalog leaves these out. */
export const UNOPENED_STATUSES = ['initialized', 'unopened'] as const;

export const isSettled = (status: string): boolean => (SETTLED_STATUSES as readonly string[]).includes(status);
export const isUnopened = (status: string): boolean => (UNOPENED_STATUSES as readonly string[]).includes(status);

export interface MarketContext {
  market: Market;
  /** Null until the event has been synced. */
  event: KalshiEvent | null;
  /** Null until the series has been synced. */
  series: Series | null;
  /** The last completed full sync didn't see this market, so its status is unknown. */
  stale: boolean;
  /** Unix seconds of the sync that last wrote it. */
  syncedAt: number;
}

export interface MarketHit {
  ticker: string;
  eventTicker: string;
  title: string;
  yesSubTitle: string;
  status: string;
  volume24h: number | null;
  closeTs: number | null;
  /** The event's title; null when the catalog has no row for the event. */
  eventTitle: string | null;
}

export interface CatalogStats {
  series: number;
  events: number;
  markets: number;
  stale: number;
  byStatus: Record<string, number>;
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    // SQLite may have rolled back already (after a full disk or an I/O error, say). A second ROLLBACK would then throw
    // "no transaction is active" in place of the error that caused the failure.
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

// ---- Series ----------------------------------------------------------------

export function upsertSeries(db: DatabaseSync, list: readonly Series[], syncedAt: number): number {
  const stmt = db.prepare(`
    INSERT INTO series (ticker, title, category, tags, frequency, fee_type, fee_multiplier, exchange_index,
                        settlement_sources, last_updated_ts, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ticker) DO UPDATE SET
      title = excluded.title, category = excluded.category, tags = excluded.tags, frequency = excluded.frequency,
      fee_type = excluded.fee_type, fee_multiplier = excluded.fee_multiplier, exchange_index = excluded.exchange_index,
      settlement_sources = excluded.settlement_sources, last_updated_ts = excluded.last_updated_ts,
      synced_at = excluded.synced_at
    WHERE excluded.synced_at >= series.synced_at`);
  return transaction(db, () => {
    for (const s of list) {
      stmt.run(
        s.ticker, s.title, s.category, JSON.stringify(s.tags), s.frequency, s.feeType, s.feeMultiplier,
        s.exchangeIndex, s.settlementSources, s.lastUpdatedTs, syncedAt,
      );
    }
    return list.length;
  });
}

function rowToSeries(r: Record<string, unknown>): Series {
  return {
    ticker: r.ticker as string,
    title: r.title as string,
    category: r.category as string,
    tags: JSON.parse(r.tags as string) as string[],
    frequency: r.frequency as string,
    feeType: r.fee_type as string,
    feeMultiplier: r.fee_multiplier as string,
    exchangeIndex: r.exchange_index as number,
    settlementSources: r.settlement_sources as string,
    lastUpdatedTs: (r.last_updated_ts as number | null) ?? null,
  };
}

// ---- Events ----------------------------------------------------------------

export function upsertEvents(db: DatabaseSync, list: readonly KalshiEvent[], syncedAt: number): number {
  const stmt = db.prepare(`
    INSERT INTO events (event_ticker, series_ticker, title, sub_title, category, exchange_index, mutually_exclusive,
                        collateral_return_type, strike_period, settlement_sources, last_updated_ts,
                        fee_type_override, fee_multiplier_override, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(event_ticker) DO UPDATE SET
      series_ticker = excluded.series_ticker, title = excluded.title, sub_title = excluded.sub_title,
      category = excluded.category, exchange_index = excluded.exchange_index,
      mutually_exclusive = excluded.mutually_exclusive, collateral_return_type = excluded.collateral_return_type,
      strike_period = excluded.strike_period, settlement_sources = excluded.settlement_sources,
      last_updated_ts = excluded.last_updated_ts, fee_type_override = excluded.fee_type_override,
      fee_multiplier_override = excluded.fee_multiplier_override, synced_at = excluded.synced_at
    WHERE excluded.synced_at >= events.synced_at`);
  return transaction(db, () => {
    for (const e of list) {
      stmt.run(
        e.eventTicker, e.seriesTicker, e.title, e.subTitle, e.category, e.exchangeIndex, e.mutuallyExclusive ? 1 : 0,
        e.collateralReturnType, e.strikePeriod, e.settlementSources, e.lastUpdatedTs,
        e.feeTypeOverride, e.feeMultiplierOverride, syncedAt,
      );
    }
    return list.length;
  });
}

function rowToEvent(r: Record<string, unknown>): KalshiEvent {
  return {
    eventTicker: r.event_ticker as string,
    seriesTicker: r.series_ticker as string,
    title: r.title as string,
    subTitle: r.sub_title as string,
    category: r.category as string,
    exchangeIndex: r.exchange_index as number,
    mutuallyExclusive: r.mutually_exclusive === 1,
    collateralReturnType: r.collateral_return_type as string,
    strikePeriod: r.strike_period as string,
    settlementSources: r.settlement_sources as string,
    lastUpdatedTs: (r.last_updated_ts as number | null) ?? null,
    feeTypeOverride: (r.fee_type_override as string | null) ?? null,
    feeMultiplierOverride: (r.fee_multiplier_override as string | null) ?? null,
  };
}

// ---- Markets ---------------------------------------------------------------

const MARKET_COLUMNS = [
  'ticker', 'event_ticker', 'exchange_index', 'market_type', 'status', 'title', 'yes_sub_title', 'no_sub_title',
  'rules_primary', 'rules_secondary', 'created_ts', 'open_ts', 'close_ts', 'expiration_ts', 'expected_expiration_ts',
  'settlement_ts', 'updated_ts', 'strike_type', 'floor_strike', 'cap_strike', 'price_level_structure', 'price_ranges',
  'result', 'settlement_value', 'notional_value', 'yes_bid', 'yes_ask', 'no_bid', 'no_ask', 'last_price', 'volume',
  'volume_24h', 'open_interest', 'yes_bid_size', 'yes_ask_size',
  // schema v6
  'custom_strike', 'functional_strike', 'settlement_bounds_type', 'expiration_value', 'fee_waiver_expiration_ts',
  'synced_at', 'stale',
] as const;

function marketParams(m: Market, syncedAt: number): SQLInputValue[] {
  const ranges = JSON.stringify(m.priceRanges.map((r) => [r.start, r.end, r.step]));
  return [
    m.ticker, m.eventTicker, m.exchangeIndex, m.marketType, m.status, m.title, m.yesSubTitle, m.noSubTitle,
    m.rulesPrimary, m.rulesSecondary, m.createdTs, m.openTs, m.closeTs, m.expirationTs, m.expectedExpirationTs,
    m.settlementTs, m.updatedTs, m.strikeType, m.floorStrike, m.capStrike, m.priceLevelStructure, ranges,
    m.result, m.settlementValue, m.notionalValue, m.yesBid, m.yesAsk, m.noBid, m.noAsk, m.lastPrice, m.volume,
    m.volume24h, m.openInterest, m.yesBidSize, m.yesAskSize,
    m.customStrike, m.functionalStrike, m.settlementBoundsType, m.expirationValue, m.feeWaiverExpirationTs,
    syncedAt, 0,
  ];
}

/**
 * Writes a batch in one transaction. A written market is never stale: it was just seen. A record is only
 * replaced by one that is at least as new (`synced_at`), so a sync page fetched before an on-demand refresh can't
 * overwrite the fresher quote that refresh wrote.
 */
export function upsertMarkets(db: DatabaseSync, list: readonly Market[], syncedAt: number): number {
  const placeholders = MARKET_COLUMNS.map(() => '?').join(', ');
  const updates = MARKET_COLUMNS.filter((c) => c !== 'ticker')
    .map((c) => `${c} = excluded.${c}`)
    .join(', ');
  const stmt = db.prepare(
    `INSERT INTO markets (${MARKET_COLUMNS.join(', ')}) VALUES (${placeholders}) ON CONFLICT(ticker) DO UPDATE SET ${updates}
     WHERE excluded.synced_at >= markets.synced_at`,
  );
  return transaction(db, () => {
    for (const m of list) stmt.run(...marketParams(m, syncedAt));
    return list.length;
  });
}

function rowToMarket(r: Record<string, unknown>): Market {
  const ranges = (JSON.parse(r.price_ranges as string) as [number, number, number][]).map(
    ([start, end, step]): PriceRange => ({ start: start!, end: end!, step: step! }),
  );
  const n = (k: string): number | null => (r[k] as number | null) ?? null;
  const s = (k: string): string | null => (r[k] as string | null) ?? null;
  return {
    ticker: r.ticker as string,
    eventTicker: r.event_ticker as string,
    exchangeIndex: r.exchange_index as number,
    marketType: r.market_type as string,
    status: r.status as string,
    title: r.title as string,
    yesSubTitle: r.yes_sub_title as string,
    noSubTitle: r.no_sub_title as string,
    rulesPrimary: r.rules_primary as string,
    rulesSecondary: r.rules_secondary as string,
    createdTs: n('created_ts'),
    openTs: n('open_ts'),
    closeTs: n('close_ts'),
    expirationTs: n('expiration_ts'),
    expectedExpirationTs: n('expected_expiration_ts'),
    settlementTs: n('settlement_ts'),
    updatedTs: n('updated_ts'),
    strikeType: s('strike_type'),
    floorStrike: s('floor_strike'),
    capStrike: s('cap_strike'),
    customStrike: s('custom_strike'),
    functionalStrike: s('functional_strike'),
    settlementBoundsType: s('settlement_bounds_type'),
    expirationValue: s('expiration_value'),
    feeWaiverExpirationTs: n('fee_waiver_expiration_ts'),
    priceLevelStructure: s('price_level_structure'),
    priceRanges: ranges,
    result: s('result'),
    settlementValue: n('settlement_value'),
    notionalValue: n('notional_value'),
    yesBid: n('yes_bid'),
    yesAsk: n('yes_ask'),
    noBid: n('no_bid'),
    noAsk: n('no_ask'),
    lastPrice: n('last_price'),
    volume: n('volume'),
    volume24h: n('volume_24h'),
    openInterest: n('open_interest'),
    yesBidSize: n('yes_bid_size'),
    yesAskSize: n('yes_ask_size'),
    mveCollectionTicker: null, // combos are never stored
    isCombo: false,
  };
}

export function getMarketContext(db: DatabaseSync, ticker: string): MarketContext | null {
  const row = db.prepare('SELECT * FROM markets WHERE ticker = ?').get(ticker) as Record<string, unknown> | undefined;
  if (!row) return null;
  const market = rowToMarket(row);
  const ev = db.prepare('SELECT * FROM events WHERE event_ticker = ?').get(market.eventTicker) as
    | Record<string, unknown>
    | undefined;
  const event = ev ? rowToEvent(ev) : null;
  const se = event
    ? (db.prepare('SELECT * FROM series WHERE ticker = ?').get(event.seriesTicker) as Record<string, unknown> | undefined)
    : undefined;
  return {
    market,
    event,
    series: se ? rowToSeries(se) : null,
    stale: row.stale === 1,
    syncedAt: row.synced_at as number,
  };
}

const escapeLike = (term: string): string => term.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * A minimal search: every word must appear in the ticker, the title or the "yes" subtitle, case-insensitively. Busiest markets first.
 * Stale markets are hidden. Each hit carries its event's title, which isn't matched: matching it too cost about a quarter second a
 * search on the real catalog (the owner's choice, 2026-11-24).
 */
export function searchMarkets(db: DatabaseSync, text: string, limit: number): MarketHit[] {
  const terms = text.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (terms.length === 0) return [];
  const cap = Math.min(100, Math.max(1, Math.floor(limit)));
  const clause = terms
    .map(() => "(m.ticker LIKE ? ESCAPE '\\' OR m.title LIKE ? ESCAPE '\\' OR m.yes_sub_title LIKE ? ESCAPE '\\')")
    .join(' AND ');
  const params: SQLInputValue[] = terms.flatMap((t) => {
    const like = `%${escapeLike(t)}%`;
    return [like, like, like];
  });
  const rows = db
    .prepare(
      `SELECT m.ticker, m.event_ticker, m.title, m.yes_sub_title, m.status, m.volume_24h, m.close_ts, e.title AS event_title
       FROM markets m LEFT JOIN events e ON e.event_ticker = m.event_ticker
       WHERE m.stale = 0 AND ${clause} ORDER BY COALESCE(m.volume_24h, 0) DESC, m.ticker LIMIT ?`,
    )
    .all(...params, cap) as Record<string, unknown>[];
  return rows.map((r) => ({
    ticker: r.ticker as string,
    eventTicker: r.event_ticker as string,
    title: r.title as string,
    yesSubTitle: r.yes_sub_title as string,
    status: r.status as string,
    volume24h: (r.volume_24h as number | null) ?? null,
    closeTs: (r.close_ts as number | null) ?? null,
    eventTitle: (r.event_title as string | null) ?? null,
  }));
}

/** The series whose ticker the text is, exactly but for case and the spaces around it (Kenning's decision 63); null when the catalog doesn't hold one, or the text isn't one ticker. */
export function seriesRef(db: DatabaseSync, text: string): SeriesRef | null {
  const ticker = text.trim().toUpperCase();
  if (ticker === '' || /\s/.test(ticker) || !isTicker(ticker)) return null;
  const row = db.prepare('SELECT ticker, title FROM series WHERE ticker = ?').get(ticker) as { ticker: string; title: string | null } | undefined;
  return row ? { seriesTicker: row.ticker, title: row.title ?? '' } : null;
}

/** The series' events with a market open (Kalshi's `active`, or `open`) and not stale, by event ticker, at most MAX_SERIES_SEEN (200); `known`: the catalog holds the series. */
export function seriesOpenEvents(db: DatabaseSync, seriesTicker: string): { known: boolean; events: WorkspaceEventRef[] } {
  const known = db.prepare('SELECT 1 FROM series WHERE ticker = ?').get(seriesTicker) !== undefined;
  const rows = db
    .prepare(
      `SELECT e.event_ticker, e.title FROM events e
       WHERE e.series_ticker = ? AND EXISTS (SELECT 1 FROM markets m WHERE m.event_ticker = e.event_ticker AND m.stale = 0 AND m.status IN ('active', 'open'))
       ORDER BY e.event_ticker LIMIT ?`,
    )
    .all(seriesTicker, MAX_SERIES_SEEN) as { event_ticker: string; title: string | null }[];
  return { known, events: rows.map((r) => ({ eventTicker: r.event_ticker, title: r.title ?? '' })) };
}

// ---- Browsing ---------------------------------------------------------------

export type { MarketRow };

export type { BrowseClosing, BrowseSort, BrowseStatus };

export interface BrowseQuery {
  /** Every word must be in the ticker, the market's title or "yes" subtitle, or its event's title. */
  text: string;
  /** An event's category (or its series'), or null for all. */
  category: string | null;
  status: BrowseStatus;
  /** Only markets that close within this long from now (never one that has closed). */
  closing: BrowseClosing;
  sort: BrowseSort;
  offset: number;
  limit: number;
}

export { MAX_BROWSE_LIMIT, MAX_BROWSE_OFFSET };

const STATUS_WORDS: Record<Exclude<BrowseStatus, 'all'>, readonly string[]> = {
  open: ['active'],
  closed: ['closed', 'determined'],
  settled: ['finalized', 'settled'],
};
const CLOSING_SECONDS: Record<Exclude<BrowseClosing, 'any'>, number> = { hour: 3600, day: 86_400, week: 7 * 86_400 };

const MARKET_ROW_COLUMNS = `m.ticker, m.event_ticker, m.title, m.yes_sub_title, m.status, m.last_price, m.yes_bid, m.yes_ask, m.volume_24h, m.close_ts,
  COALESCE(NULLIF(e.category, ''), s.category, '') AS category`;
const MARKET_ROW_FROM = `FROM markets m LEFT JOIN events e ON e.event_ticker = m.event_ticker LEFT JOIN series s ON s.ticker = e.series_ticker`;

function rowOf(r: Record<string, unknown>): MarketRow {
  const n = (v: unknown): number | null => (typeof v === 'number' ? v : null);
  return {
    ticker: r.ticker as string,
    eventTicker: r.event_ticker as string,
    title: r.title as string,
    yesSubTitle: r.yes_sub_title as string,
    category: (r.category as string) ?? '',
    status: r.status as string,
    lastPrice: n(r.last_price),
    yesBid: n(r.yes_bid),
    yesAsk: n(r.yes_ask),
    volume24h: n(r.volume_24h),
    closeTs: n(r.close_ts),
  };
}

/**
 * The markets that match a browse query, a page of them, with whether another page follows. Stale markets (the last full sync did not
 * see them) are hidden, as in the search. The sort is the busiest first (24-hour volume) or the soonest to close first, the ones with
 * no closing time last.
 */
export function browseMarkets(db: DatabaseSync, q: BrowseQuery, nowSec: number): { rows: MarketRow[]; hasMore: boolean } {
  const { sql, params, limit } = browseStatement(q, nowSec);
  const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
  return { rows: rows.slice(0, limit).map(rowOf), hasMore: rows.length > limit };
}

/** The statement of a browse query, its parameters, and the page size it asks for (one more is selected, to know if another page follows). */
export function browseStatement(q: BrowseQuery, nowSec: number): { sql: string; params: SQLInputValue[]; limit: number } {
  const where: string[] = ['m.stale = 0'];
  const params: SQLInputValue[] = [];
  if (q.status !== 'all') {
    const words = STATUS_WORDS[q.status];
    where.push(`m.status IN (${words.map(() => '?').join(', ')})`);
    params.push(...words);
  }
  if (q.category !== null) {
    where.push("COALESCE(NULLIF(e.category, ''), s.category, '') = ?");
    params.push(q.category);
  }
  if (q.closing !== 'any') {
    where.push('m.close_ts > ? AND m.close_ts <= ?');
    params.push(nowSec, nowSec + CLOSING_SECONDS[q.closing]);
  }
  for (const term of q.text.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)) {
    const like = `%${escapeLike(term)}%`;
    where.push("(m.ticker LIKE ? ESCAPE '\\' OR m.title LIKE ? ESCAPE '\\' OR m.yes_sub_title LIKE ? ESCAPE '\\' OR e.title LIKE ? ESCAPE '\\')");
    params.push(like, like, like, like);
  }
  const order = q.sort === 'closing' ? '(m.close_ts IS NULL), m.close_ts ASC, m.ticker' : 'COALESCE(m.volume_24h, 0) DESC, m.ticker';
  const limit = Math.min(MAX_BROWSE_LIMIT, Math.max(1, Math.floor(q.limit)));
  const offset = Math.min(MAX_BROWSE_OFFSET, Math.max(0, Math.floor(q.offset)));
  return {
    sql: `SELECT ${MARKET_ROW_COLUMNS} ${MARKET_ROW_FROM} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`,
    params: [...params, limit + 1, offset],
    limit,
  };
}

/** The categories the catalog has (of events, else of their series), sorted, without the empty one. */
export function catalogCategories(db: DatabaseSync): string[] {
  const rows = db
    .prepare(`SELECT DISTINCT COALESCE(NULLIF(e.category, ''), s.category, '') AS category ${MARKET_ROW_FROM} WHERE m.stale = 0`)
    .all() as { category: string }[];
  return rows.map((r) => r.category).filter((c) => c !== '').sort((a, b) => a.localeCompare(b));
}

/** The rows of the given markets, in the order asked, those the catalog does not hold left out (stale ones are kept: they are on a list). */
export function marketRows(db: DatabaseSync, tickers: readonly string[]): MarketRow[] {
  const list = tickers.slice(0, MAX_BROWSE_LIMIT);
  if (list.length === 0) return [];
  const rows = db
    .prepare(`SELECT ${MARKET_ROW_COLUMNS} ${MARKET_ROW_FROM} WHERE m.ticker IN (${list.map(() => '?').join(', ')})`)
    .all(...list) as Record<string, unknown>[];
  const byTicker = new Map(rows.map((r) => [r.ticker as string, rowOf(r)]));
  return list.map((t) => byTicker.get(t)).filter((r): r is MarketRow => r !== undefined);
}

export function catalogStats(db: DatabaseSync): CatalogStats {
  const count = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const byStatus: Record<string, number> = {};
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM markets GROUP BY status').all() as {
    status: string;
    n: number;
  }[]) {
    byStatus[r.status] = r.n;
  }
  const stale = (db.prepare('SELECT COUNT(*) AS n FROM markets WHERE stale = 1').get() as { n: number }).n;
  return { series: count('series'), events: count('events'), markets: count('markets'), stale, byStatus };
}

/**
 * After a COMPLETED full sync: flags markets that sync didn't write (and that
 * aren't already settled) as stale, meaning "status unknown", never "removed".
 * Returns how many were flagged.
 */
export function markUnseen(db: DatabaseSync, before: number): number {
  const settled = SETTLED_STATUSES.map(() => '?').join(', ');
  const result = db
    .prepare(`UPDATE markets SET stale = 1 WHERE synced_at < ? AND stale = 0 AND status NOT IN (${settled})`)
    .run(before, ...SETTLED_STATUSES);
  return Number(result.changes);
}

const notIn = (column: string, exclude: readonly string[]): string =>
  exclude.length > 0 ? ` AND ${column} NOT IN (${exclude.map(() => '?').join(', ')})` : '';

/**
 * Event tickers that markets refer to but the events table lacks, in ticker order. `exclude` skips tickers
 * already known to be unfetchable, so they can't fill every batch and starve the rest.
 */
export function missingEventTickers(db: DatabaseSync, limit: number, exclude: readonly string[] = []): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT m.event_ticker AS t FROM markets m
       LEFT JOIN events e ON e.event_ticker = m.event_ticker
       WHERE e.event_ticker IS NULL${notIn('m.event_ticker', exclude)} ORDER BY t LIMIT ?`,
    )
    .all(...exclude, limit) as { t: string }[];
  return rows.map((r) => r.t);
}

/** Series tickers that events refer to but the series table lacks. See `missingEventTickers`. */
export function missingSeriesTickers(db: DatabaseSync, limit: number, exclude: readonly string[] = []): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT e.series_ticker AS t FROM events e
       LEFT JOIN series s ON s.ticker = e.series_ticker
       WHERE s.ticker IS NULL${notIn('e.series_ticker', exclude)} ORDER BY t LIMIT ?`,
    )
    .all(...exclude, limit) as { t: string }[];
  return rows.map((r) => r.t);
}

/** Markets flagged stale (a completed full sync didn't see them), in ticker order, skipping `exclude`. */
export function staleTickers(db: DatabaseSync, limit: number, exclude: readonly string[] = []): string[] {
  const rows = db
    .prepare(`SELECT ticker FROM markets WHERE stale = 1${notIn('ticker', exclude)} ORDER BY ticker LIMIT ?`)
    .all(...exclude, limit) as { ticker: string }[];
  return rows.map((r) => r.ticker);
}

/** Which of these market tickers are already in the catalog. */
export function existingTickers(db: DatabaseSync, tickers: readonly string[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < tickers.length; i += 500) {
    const part = tickers.slice(i, i + 500);
    const rows = db
      .prepare(`SELECT ticker FROM markets WHERE ticker IN (${part.map(() => '?').join(', ')})`)
      .all(...part) as { ticker: string }[];
    for (const r of rows) found.push(r.ticker);
  }
  return found;
}
