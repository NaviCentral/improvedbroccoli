/**
 * Where improvedbroccoli's records begin (decisions 7 and 25): 2026-01-01 00:00 in US Eastern, at the year boundary of the clock the year's
 * figures use (`easternDate`, form-8949.ts; records-year.ts). Nothing timed before it is taken into the ledger from Kalshi's history:
 *  - the records backfill (backfill.ts) asks for no fill before it, and records none that Kalshi returns anyway;
 *  - the hourly reader of the account's other records (account-records.ts) asks for no settlement or credit before it, and keeps no item of any
 *    of its lists that is timed before it (deposits, withdrawals and the two transfer lists have no time filter at Kalshi, so they are cut here);
 *  - the fill catch-up (fill-catchup.ts) asks for no fill before it, and records none that Kalshi returns anyway. With an empty ledger it starts
 *    at the local midnight of the day it runs, but after a backfill and before its first stored mark it starts at the local midnight of the
 *    earliest fill's day, which can be in 2025 (a PC west of US Eastern, a first fill early on 1 January).
 */

/** 2026-01-01T00:00:00 US Eastern (EST, UTC-5), that is 2026-01-01T05:00:00Z, in Unix milliseconds. */
export const RECORDS_START_MS = 1_767_243_600_000;

/**
 * The `min_ts` sent to Kalshi for a list read from the records' start: one second before it, in Unix seconds. Kalshi's docs say only "filter
 * items after this Unix timestamp" for fills and settlements, without saying whether the second itself is in, or which of an item's times is
 * compared, so the filter only narrows the read. The exact cut is made by each item's own time, against `RECORDS_START_MS`.
 */
export const RECORDS_START_MIN_TS = RECORDS_START_MS / 1000 - 1;
