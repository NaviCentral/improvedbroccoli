/**
 * Candles in `marketdata.db`, plus a record of which stretches have been fetched.
 *
 * Candles are keyed by Kalshi's own END stamp (exact, and what the API windows
 * on), with the open time derived at read time. Coverage ranges are in the same
 * end-stamp domain, inclusive on both sides (see ranges.ts).
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Period } from '@improvedbroccoli/protocol';
import type { Candle } from '../kalshi/types';
import { barEnd, barOpen, sourcePeriod } from '../live/period';
import { derive } from './derive';
import { transaction } from './catalog-store';
import { mergeRange, type Range } from './ranges';

export function putCandles(
  db: DatabaseSync,
  ticker: string,
  periodMinutes: number,
  candles: readonly Candle[],
  covered?: Range,
): void {
  const stmt = db.prepare(`
    INSERT INTO candles (ticker, period_minutes, end_ts,
      p_open, p_high, p_low, p_close, p_mean, p_prev,
      bid_open, bid_high, bid_low, bid_close, ask_open, ask_high, ask_low, ask_close, volume, open_interest)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ticker, period_minutes, end_ts) DO UPDATE SET
      p_open = excluded.p_open, p_high = excluded.p_high, p_low = excluded.p_low, p_close = excluded.p_close,
      p_mean = excluded.p_mean, p_prev = excluded.p_prev,
      bid_open = excluded.bid_open, bid_high = excluded.bid_high, bid_low = excluded.bid_low, bid_close = excluded.bid_close,
      ask_open = excluded.ask_open, ask_high = excluded.ask_high, ask_low = excluded.ask_low, ask_close = excluded.ask_close,
      volume = excluded.volume, open_interest = excluded.open_interest`);
  transaction(db, () => {
    for (const c of candles) {
      if (c.periodMinutes !== periodMinutes) throw new RangeError('candle period does not match');
      const v: SQLInputValue[] = [
        ticker, periodMinutes, c.endTs,
        c.price.open, c.price.high, c.price.low, c.price.close, c.price.mean, c.price.previous,
        c.yesBid.open, c.yesBid.high, c.yesBid.low, c.yesBid.close,
        c.yesAsk.open, c.yesAsk.high, c.yesAsk.low, c.yesAsk.close,
        c.volume, c.openInterest,
      ];
      stmt.run(...v);
    }
    if (covered) {
      const merged = mergeRange(readCoverage(db, ticker, periodMinutes), covered);
      db.prepare('DELETE FROM candle_coverage WHERE ticker = ? AND period_minutes = ?').run(ticker, periodMinutes);
      const ins = db.prepare('INSERT INTO candle_coverage (ticker, period_minutes, lo, hi) VALUES (?, ?, ?, ?)');
      for (const r of merged) ins.run(ticker, periodMinutes, r.lo, r.hi);
    }
  });
}

function readCoverage(db: DatabaseSync, ticker: string, periodMinutes: number): Range[] {
  return db
    .prepare('SELECT lo, hi FROM candle_coverage WHERE ticker = ? AND period_minutes = ? ORDER BY lo')
    .all(ticker, periodMinutes) as unknown as Range[];
}

export const getCoverage = readCoverage;

/** Candles whose END stamp lies in `[lo, hi]`, oldest first. */
export function getCandles(db: DatabaseSync, ticker: string, periodMinutes: number, lo: number, hi: number): Candle[] {
  const rows = db
    .prepare(
      `SELECT * FROM candles WHERE ticker = ? AND period_minutes = ? AND end_ts BETWEEN ? AND ? ORDER BY end_ts`,
    )
    .all(ticker, periodMinutes, lo, hi) as Record<string, unknown>[];
  const n = (r: Record<string, unknown>, k: string): number | null => (r[k] as number | null) ?? null;
  return rows.map((r) => {
    const endTs = r.end_ts as number;
    return {
      openTs: endTs - periodMinutes * 60,
      endTs,
      periodMinutes,
      price: {
        open: n(r, 'p_open'), high: n(r, 'p_high'), low: n(r, 'p_low'), close: n(r, 'p_close'),
        mean: n(r, 'p_mean'), previous: n(r, 'p_prev'),
      },
      yesBid: { open: n(r, 'bid_open'), high: n(r, 'bid_high'), low: n(r, 'bid_low'), close: n(r, 'bid_close') },
      yesAsk: { open: n(r, 'ask_open'), high: n(r, 'ask_high'), low: n(r, 'ask_low'), close: n(r, 'ask_close') },
      volume: r.volume as number,
      openInterest: r.open_interest as number,
    };
  });
}

/**
 * Bars of a derived timeframe whose open time is in `[fromTs, toTs)`, built from the stored bars they are made of: 1-minute
 * bars for the timeframes below an hour, 1-hour bars above. The caller makes sure those are stored (CandleService does).
 * The last bucket may be partly filled (the one still forming); a bucket none of whose bars are stored is absent.
 */
export function getDerivedCandles(db: DatabaseSync, ticker: string, periodMinutes: Period, fromTs: number, toTs: number): Candle[] {
  const source = sourcePeriod(periodMinutes);
  const firstBucket = barOpen(fromTs, periodMinutes);
  const lastBucket = barOpen(toTs - 1, periodMinutes);
  const bars = getCandles(db, ticker, source, firstBucket + source * 60, barEnd(lastBucket, periodMinutes));
  return derive(bars, periodMinutes).filter((c) => c.openTs >= fromTs && c.openTs < toTs);
}
