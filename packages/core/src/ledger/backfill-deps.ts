/**
 * What the records backfill (backfill.ts) is given to touch the world: the ledger, Kalshi's market reads and the clock (the records phase's
 * step 2; docs/ledger.md, "As built (the backfill, the records phase's step 2)"). Kept out of the core's control file so the ledger's tests can reach it. It reads
 * Kalshi's fills through the fill catch-up's reader (given as it is) and only adds to the ledger.
 *
 * `record` hands every fill read to the ledger as the fill catch-up does (source `rest`, with Kalshi's item as its raw text), so the store
 * decides whether a copy is a repeat, an extra (it adds facts such as the subaccount) or a conflict. It skips only an exact repeat of a
 * trade ID with the same raw text seen in this run (the live and the historical tier can both list a fill). It counts a fill as new when
 * the ledger didn't hold its trade ID before this run and no earlier copy in the run has been counted. The run's memory of what was
 * handed over is cleared by `drained`, which the run calls once all its fills are recorded (a cancelled run's memory stays until the next
 * one drains: a copy it holds was already handed to the ledger, so skipping it again loses nothing).
 */
import { KalshiHttpError, type KalshiPublicClient } from '../kalshi/client';
import type { FillReader, RestFill } from '../kalshi/orders';
import { Priority } from '../kalshi/rate-limiter';
import type { Market } from '../kalshi/types';
import type { BackfillDeps } from './backfill';
import { FILL_DRAIN_POLL_MS, FILL_DRAIN_WAIT_MS } from './fill-catchup';
import type { LedgerService } from './ledger-service';

/** The parts of the ledger service the backfill touches (`backfillTickers` is optional so a stand-in need not have it). */
export type BackfillLedger = Pick<LedgerService, 'record' | 'getFill' | 'pending' | 'addRecord'> & Partial<Pick<LedgerService, 'backfillTickers'>>;

export interface BackfillDepsOptions {
  ledger: BackfillLedger;
  /** Kalshi's REST client: the live market read, and the historical one. */
  rest: Pick<KalshiPublicClient, 'market' | 'historicalMarket'>;
  /** Kalshi's fills (the fill catch-up's reader): live and historical tiers, every subaccount when none is named. */
  fills: FillReader;
  /** The PC's clock (default `Date.now`). */
  now?: () => number;
  /** How often `drained` looks at the ledger's queue, and how long it waits at most (the fill catch-up's own, by default). */
  drainPollMs?: number;
  drainWaitMs?: number;
}

/** A wait that the signal ends at once. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}

export function createBackfillDeps(o: BackfillDepsOptions): BackfillDeps {
  const { ledger, rest } = o;
  const now = o.now ?? Date.now;
  const pollMs = o.drainPollMs ?? FILL_DRAIN_POLL_MS;
  const waitMs = o.drainWaitMs ?? FILL_DRAIN_WAIT_MS;
  /** This run's trade IDs and the raw text of each copy handed to the ledger. */
  let handed = new Map<string, Set<string>>();

  /** One market from one endpoint; null on a 404 (Kalshi has no such market there), any other error thrown. */
  const lookup = async (signal: AbortSignal, get: () => Promise<Market>): Promise<Market | null> => {
    if (signal.aborted) throw new Error('cancelled');
    try {
      return await get();
    } catch (err) {
      if (err instanceof KalshiHttpError && err.status === 404) return null;
      throw err;
    }
  };

  return {
    fills: o.fills,
    async record(batch: readonly RestFill[]): Promise<number> {
      let fresh = 0;
      for (const item of batch) {
        const id = item.fill.tradeId;
        const raws = handed.get(id);
        if (raws?.has(item.raw)) continue;
        // The ledger's write is queued and says nothing of what was new: a trade ID it doesn't hold, seen first in this run, is.
        if (raws === undefined && (await ledger.getFill(id)) === undefined) fresh += 1;
        ledger.record({ source: 'rest', receivedAtMs: now(), fill: item.fill, raw: item.raw });
        if (raws === undefined) handed.set(id, new Set([item.raw]));
        else raws.add(item.raw);
      }
      return fresh;
    },
    async drained(signal: AbortSignal): Promise<boolean> {
      handed = new Map(); // the run's fills are all recorded: its memory of them ends here
      for (let waited = 0; ; waited += pollMs) {
        if (signal.aborted) return false;
        if (ledger.pending() === 0) return true;
        if (waited >= waitMs) return false;
        await sleep(pollMs, signal);
      }
    },
    async tickers(): Promise<{ held: string[]; settled: string[] }> {
      if (ledger.backfillTickers === undefined) throw new Error('the ledger cannot list its markets');
      return ledger.backfillTickers();
    },
    // The live endpoint, then the historical one when the live one answers 404; null when Kalshi has neither. Background priority: behind the order path's.
    async market(ticker: string, signal: AbortSignal): Promise<Market | null> {
      return (await lookup(signal, () => rest.market(ticker, Priority.Background))) ?? (await lookup(signal, () => rest.historicalMarket(ticker, Priority.Background)));
    },
    async addResult({ ticker, settledMs, raw }): Promise<boolean> {
      return (await ledger.addRecord({ kind: 'market-result', key: ticker, receivedAtMs: now(), recordTimeMs: settledMs, raw })) === 'added';
    },
    now: () => now(),
  };
}
