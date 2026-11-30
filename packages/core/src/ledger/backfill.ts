/**
 * The records backfill (the records phase's step 2; docs/ledger.md, "As built (the backfill, the records phase's step 2)"). On the owner's word it
 * reads, from Kalshi, everything the lots need that the ledger may lack, from the records' start on (2026-01-01 00:00 US Eastern; decision 7,
 * records-start.ts):
 *  1. Every fill Kalshi has from the records' start, the live tier (`GET /portfolio/fills`) and then the historical one (`GET /historical/fills`),
 *     each read once from the start (`min_ts` one second before it, `RECORDS_START_MIN_TS`, and no subaccount: Kalshi returns every subaccount's
 *     fills when none is named), a page at a time (`FILL_PAGE_LIMIT`) through the fill catch-up's reader. A fill timed before the start that Kalshi
 *     returns anyway is dropped from its page before anything else sees it: it is not recorded, not counted and its market is not read (one
 *     without a usable time is counted in `fillsUnreadable`, as an item that couldn't be parsed is). Each
 *     page's remaining fills go to `record`, which records the fills as the fill catch-up does
 *     (source `rest`; a repeat is skipped) and says how many were new; then the run waits for the ledger's write queue to empty (`drained`:
 *     backpressure, so a long history can't pile up in memory). A page that can't be read, a cursor that comes again, more pages than
 *     `FILL_MAX_PAGES`, a ledger that can't keep a page, or one that doesn't empty its queue in time fails the run. A page with items that
 *     couldn't be parsed records its readable fills, adds the unreadable ones to `fillsUnreadable`, and the paging goes on (the run still ends
 *     'done'; the page shows the count).
 *  2. For each market the ledger's fills name (`tickers()`, plus the markets of every fill this run read) that has no settlement or
 *     market-result record yet, the market as Kalshi has it (`market()`: the live endpoint, then the historical one). One that has settled
 *     with a result of yes, no or scalar gets a `market-result` record (`addResult`) holding improvedbroccoli's summary of the read:
 *     `{ ticker, status, result, yes_payout, settled_ms, [settled_ms_from: 'close'] }` (the raw text has no `endpoint` field: `market()` can't
 *     say which endpoint answered), `yes_payout` what a YES contract paid in $0.0001 (yes 10000, no 0, scalar the market's settlement value)
 *     and `settled_ms` Kalshi's settlement time (its close time, marked `settled_ms_from: 'close'` and counted in `resultsFromClose`, only
 *     when Kalshi gives none). A market not settled yet, with no result or a void one, with a scalar result and no value, with a yes or no
 *     result whose settlement value (when it has one) disagrees with it, or that Kalshi doesn't have is skipped (`marketsSkipped`). A market
 *     whose read fails counts in `marketsFailed` and the run goes on (the backfill can be run again); 5 failed reads in a row fail the run,
 *     and a read that works resets that run of failures.
 *  3. Status 'done'.
 *
 * It only reads from Kalshi and only adds to the ledger (the ledger never changes a row it holds). One run at a time: `start` during a
 * run does nothing, and a finished run's state stays until the next `start`. `cancel` ends the run at once as far as the state goes (status
 * 'cancelled'); the run stops at its next read or page, and nothing it reads after that is recorded. `stop` (the core is stopping) ends
 * any run with no state change after.
 *
 * Nothing is logged here: no fill, ticker or count goes to a line. `step` is for the page; `error` is plain words, never Kalshi's text,
 * an ID or a ticker.
 */
import type { RecordsBackfillState } from '@improvedbroccoli/protocol';
import type { FillReader, FillsRead, RestFill } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import { FILL_MAX_PAGES, FILL_PAGE_LIMIT } from './fill-catchup';
import { RECORDS_START_MIN_TS, RECORDS_START_MS } from './records-start';

export interface BackfillDeps {
  /** Kalshi's fills (the fill catch-up's reader): live and historical tiers. */
  fills: FillReader;
  /** Records fills read over REST into the ledger as the fill catch-up does (source 'rest', each with Kalshi's item as its raw text; a
   *  repeat skipped); returns how many were new. */
  record(fills: readonly RestFill[]): Promise<number>;
  /** True once the ledger's write queue is empty; false when it doesn't empty in time or the signal fires. */
  drained(signal: AbortSignal): Promise<boolean>;
  /** The markets the ledger's fills name (every subaccount), and those that already have a settlement or market-result record. */
  tickers(): Promise<{ held: string[]; settled: string[] }>;
  /** One market: Kalshi's live endpoint, then the historical one; null when Kalshi has no such market. */
  market(ticker: string, signal: AbortSignal): Promise<Market | null>;
  /** Keeps a market's result in the ledger (kind 'market-result', key the ticker, no subaccount, record time `settledMs`); false when the same text was already kept. */
  addResult(input: { ticker: string; settledMs: number; raw: string }): Promise<boolean>;
  now(): number;
}

export interface RecordsBackfill {
  /** Begins a run; a run already going is left as it is. */
  start(): void;
  /** Stops the run at its next read (status 'cancelled'). */
  cancel(): void;
  state(): RecordsBackfillState;
  /** Ends any run (the core is stopping); no state change after. */
  stop(): void;
}

const E_FILLS = "Kalshi's fills could not all be read. Try again in a moment.";
const E_LEDGER = "improvedbroccoli's ledger could not keep what was read. Try again in a moment.";
const E_DRAINED = "improvedbroccoli's ledger is still writing what was read; try again in a moment.";
const E_MARKETS = "Kalshi couldn't be reached for the market results; read again to continue.";
const E_TICKERS = "improvedbroccoli's ledger could not list the markets traded. Try again in a moment.";

/** Thrown inside a run to end it as failed, with the words the owner sees. */
class Failed extends Error {
  constructor(readonly plain: string) {
    super('backfill failed');
  }
}

/** Thrown inside a run that was cancelled or stopped meanwhile. */
class Ended extends Error {
  constructor() {
    super('backfill ended');
  }
}

const IDLE: RecordsBackfillState = {
  status: 'idle',
  step: '',
  fillsRead: 0,
  fillsAdded: 0,
  marketsToRead: 0,
  marketsRead: 0,
  resultsAdded: 0,
  marketsSkipped: 0,
  marketsFailed: 0,
  fillsUnreadable: 0,
  resultsFromClose: 0,
  startedAtMs: null,
  endedAtMs: null,
  error: null,
};

const SETTLED_STATUSES = new Set(['settled', 'finalized']);
/** This many market reads failing one after another end the run. */
const MAX_FAILED_IN_A_ROW = 5;

function grouped(n: number): string {
  return n.toLocaleString('en-US');
}

export function createRecordsBackfill(deps: BackfillDeps): RecordsBackfill {
  let s: RecordsBackfillState = { ...IDLE };
  /** The run going (its token), or 0. A token that isn't the current one belongs to a run that was cancelled or stopped. */
  let current = 0;
  let nextToken = 0;
  let controller: AbortController | undefined;
  let stopped = false;

  const clock = (): number => {
    try {
      const t = deps.now();
      return typeof t === 'number' && Number.isFinite(t) ? t : Date.now();
    } catch {
      return Date.now();
    }
  };

  function end(token: number, status: 'done' | 'failed' | 'cancelled', error: string | null): void {
    if (token !== current) return;
    current = 0;
    controller = undefined;
    s = { ...s, status, step: '', error, endedAtMs: clock() };
  }

  /** Applies a change to the state while the run is still the current one; throws Ended when it isn't. */
  function set(token: number, change: Partial<RecordsBackfillState>): void {
    if (token !== current) throw new Ended();
    s = { ...s, ...change };
  }

  function alive(token: number): void {
    if (token !== current) throw new Ended();
  }

  function stepFor(label: string, tierRead: number): string {
    return tierRead > 0 ? `${label}: ${grouped(tierRead)} so far…` : `${label}…`;
  }

  /** Waits for the ledger's write queue to empty; fails the run when it doesn't in time. */
  async function waitDrained(token: number, signal: AbortSignal): Promise<void> {
    let ok: boolean;
    try {
      ok = await deps.drained(signal);
    } catch {
      ok = false;
    }
    alive(token);
    if (ok !== true) throw new Failed(E_DRAINED);
  }

  /** Every page of one tier, each recorded as it is read (and the ledger's queue emptied before the next); the markets of the fills go to `named`. */
  async function readTier(token: number, signal: AbortSignal, older: boolean, named: Set<string>): Promise<void> {
    const label = older ? "Reading fills from Kalshi's older records" : 'Reading fills from Kalshi';
    const seen = new Set<string>();
    let cursor: string | undefined;
    let tierRead = 0;
    set(token, { step: stepFor(label, 0) });
    for (let page = 0; page < FILL_MAX_PAGES; page++) {
      alive(token);
      let read: FillsRead;
      try {
        const q = cursor === undefined ? { minTs: RECORDS_START_MIN_TS, limit: FILL_PAGE_LIMIT } : { minTs: RECORDS_START_MIN_TS, limit: FILL_PAGE_LIMIT, cursor };
        read = await (older ? deps.fills.getHistoricalFills(q) : deps.fills.getFills(q));
      } catch {
        alive(token);
        throw new Failed(E_FILLS);
      }
      alive(token);
      if (read.kind !== 'ok' || !Array.isArray(read.fills) || typeof read.cursor !== 'string') throw new Failed(E_FILLS);
      // The exact cut at the records' start (decision 7). A fill without a usable time can't be placed either side of it, so it is counted
      // as unreadable, like an item that couldn't be parsed (a parsed REST fill always has a time).
      let untimed = 0;
      const fills = read.fills.filter((f) => {
        const t = f.fill?.tsMs;
        if (typeof t !== 'number' || !Number.isFinite(t)) {
          untimed += 1;
          return false;
        }
        return t >= RECORDS_START_MS;
      });
      const unreadable = (typeof read.skipped === 'number' && Number.isFinite(read.skipped) && read.skipped > 0 ? read.skipped : 0) + untimed;
      if (fills.length > 0) {
        let added: number;
        try {
          added = await deps.record(fills);
        } catch {
          alive(token);
          throw new Failed(E_LEDGER);
        }
        alive(token);
        for (const f of fills) {
          const t = f.fill?.ticker;
          if (typeof t === 'string' && t !== '') named.add(t);
        }
        tierRead += fills.length;
        set(token, {
          fillsRead: s.fillsRead + fills.length,
          fillsAdded: s.fillsAdded + (Number.isFinite(added) && added > 0 ? added : 0),
          fillsUnreadable: s.fillsUnreadable + unreadable,
          step: stepFor(label, tierRead),
        });
        await waitDrained(token, signal);
      } else if (unreadable > 0) set(token, { fillsUnreadable: s.fillsUnreadable + unreadable });
      if (read.cursor === '') return;
      if (seen.has(read.cursor)) throw new Failed(E_FILLS); // it would page for ever
      seen.add(read.cursor);
      cursor = read.cursor;
    }
    throw new Failed(E_FILLS); // more pages than the cap
  }

  /** The result record's text for a market, with the time it settled; null when the market has no result to keep. */
  function resultOf(ticker: string, m: Market): { settledMs: number; raw: string; fromClose: boolean } | null {
    const status = m.status;
    const result = m.result;
    if (typeof status !== 'string' || !SETTLED_STATUSES.has(status)) return null;
    let yesPayout: number;
    const value = m.settlementValue;
    if (result === 'yes' || result === 'no') {
      yesPayout = result === 'yes' ? 10000 : 0;
      if (typeof value === 'number' && value !== yesPayout) return null; // a value that disagrees with the result: trust neither
    } else if (result === 'scalar') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 10000) return null;
      yesPayout = value;
    } else return null; // void, empty or anything else
    let settledMs: number;
    let fromClose = false;
    if (typeof m.settlementTs === 'number' && Number.isFinite(m.settlementTs)) settledMs = Math.round(m.settlementTs * 1000);
    else if (typeof m.closeTs === 'number' && Number.isFinite(m.closeTs)) {
      settledMs = Math.round(m.closeTs * 1000);
      fromClose = true;
    } else return null;
    const summary: Record<string, unknown> = { ticker, status, result, yes_payout: yesPayout, settled_ms: settledMs };
    if (fromClose) summary.settled_ms_from = 'close';
    return { settledMs, raw: JSON.stringify(summary), fromClose };
  }

  async function readResults(token: number, signal: AbortSignal, named: ReadonlySet<string>): Promise<void> {
    await waitDrained(token, signal);
    let lists: { held: string[]; settled: string[] };
    try {
      lists = await deps.tickers();
    } catch {
      alive(token);
      throw new Failed(E_TICKERS);
    }
    alive(token);
    const settled = new Set(lists.settled);
    const todo: string[] = [];
    const queued = new Set<string>();
    for (const t of [...lists.held, ...named]) {
      if (settled.has(t) || queued.has(t)) continue;
      queued.add(t);
      todo.push(t);
    }
    set(token, { marketsToRead: todo.length, step: todo.length > 0 ? `Reading market results: 0 of ${grouped(todo.length)}` : '' });
    let failedInARow = 0;
    for (const ticker of todo) {
      alive(token);
      let market: Market | null = null;
      let readOk = true;
      try {
        market = await deps.market(ticker, signal);
      } catch {
        alive(token);
        readOk = false;
      }
      alive(token);
      if (readOk) failedInARow = 0;
      else if (++failedInARow >= MAX_FAILED_IN_A_ROW) {
        set(token, { marketsRead: s.marketsRead + 1, marketsFailed: s.marketsFailed + 1 });
        throw new Failed(E_MARKETS);
      }
      let skipped = false;
      if (!readOk) {
        // counted below as failed, not skipped
      } else if (market === null) skipped = true;
      else {
        const result = resultOf(ticker, market);
        if (result === null) skipped = true;
        else {
          let added: boolean;
          try {
            added = await deps.addResult({ ticker, settledMs: result.settledMs, raw: result.raw });
          } catch {
            alive(token);
            throw new Failed(E_LEDGER);
          }
          alive(token);
          if (added) set(token, { resultsAdded: s.resultsAdded + 1, resultsFromClose: s.resultsFromClose + (result.fromClose ? 1 : 0) });
        }
      }
      const read = s.marketsRead + 1;
      set(token, {
        marketsRead: read,
        marketsSkipped: s.marketsSkipped + (skipped ? 1 : 0),
        marketsFailed: s.marketsFailed + (readOk ? 0 : 1),
        step: `Reading market results: ${grouped(read)} of ${grouped(todo.length)}`,
      });
    }
  }

  async function run(token: number, signal: AbortSignal): Promise<void> {
    try {
      const named = new Set<string>();
      await readTier(token, signal, false, named);
      await readTier(token, signal, true, named);
      await readResults(token, signal, named);
      end(token, 'done', null);
    } catch (e) {
      if (e instanceof Failed) end(token, 'failed', e.plain);
      else if (!(e instanceof Ended)) end(token, 'failed', E_FILLS);
      // Ended: cancel or stop has already set the state (or, for stop, left it)
    }
  }

  return {
    start(): void {
      if (stopped || current !== 0) return;
      const token = ++nextToken;
      current = token;
      const ctl = new AbortController();
      controller = ctl;
      s = { ...IDLE, status: 'running', step: 'Reading fills from Kalshi…', startedAtMs: clock() };
      void run(token, ctl.signal);
    },
    cancel(): void {
      if (current === 0) return;
      const token = current;
      const ctl = controller;
      end(token, 'cancelled', null);
      try {
        ctl?.abort();
      } catch {
        // nothing to do
      }
    },
    state(): RecordsBackfillState {
      return { ...s };
    },
    stop(): void {
      stopped = true;
      current = 0;
      const ctl = controller;
      controller = undefined;
      try {
        ctl?.abort();
      } catch {
        // nothing to do
      }
    },
  };
}
