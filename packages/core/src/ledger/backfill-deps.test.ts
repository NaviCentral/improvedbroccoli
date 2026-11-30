import { describe, expect, it } from 'vitest';
import { KalshiHttpError } from '../kalshi/client';
import type { FillReader, RestFill } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { PrivateFill } from '../live/private-messages';
import { createBackfillDeps, type BackfillLedger } from './backfill-deps';
import type { AddRecordResult, LedgerFillInput } from './types';

// The records backfill's deps against a fake ledger and a fake REST client: everything here is synthetic.

const item = (id: string, raw = `{"trade_id":"${id}"}`): RestFill => ({ fill: { tradeId: id } as PrivateFill, raw });
const market = { status: 'finalized', result: 'yes' } as Market;
const notFound = (): KalshiHttpError => new KalshiHttpError(404, '/markets/X', 'not found');

function rig(over: { held?: string[]; pending?: () => number; added?: AddRecordResult; live?: () => Promise<Market>; old?: () => Promise<Market> } = {}) {
  const recorded: LedgerFillInput[] = [];
  const results: unknown[] = [];
  const held = new Set(over.held ?? []);
  const ledger = {
    record: (input: LedgerFillInput) => void recorded.push(input),
    getFill: async (id: string) => (held.has(id) ? ({} as never) : undefined),
    pending: over.pending ?? (() => 0),
    addRecord: async (input: unknown) => (results.push(input), over.added ?? 'added'),
  } as unknown as BackfillLedger;
  const rest = { market: over.live ?? (async () => market), historicalMarket: over.old ?? (async () => market) };
  const deps = createBackfillDeps({ ledger, rest, fills: {} as FillReader, now: () => 1_800_000_000_000, drainPollMs: 5, drainWaitMs: 40 });
  return { deps, recorded, results };
}

describe("the records backfill's deps", () => {
  it('waits for a lagging queue to empty, gives up when it does not in time, and stops at once when the signal fires', async () => {
    let n = 3;
    expect(await rig({ pending: () => (n > 0 ? n-- : 0) }).deps.drained(new AbortController().signal)).toBe(true);
    expect(n).toBe(0);
    const stuck = rig({ pending: () => 2 }).deps;
    const t = Date.now();
    expect(await stuck.drained(new AbortController().signal)).toBe(false);
    expect(Date.now() - t).toBeGreaterThanOrEqual(35);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 10);
    const t2 = Date.now();
    expect(await rig({ pending: () => 2 }).deps.drained(ctl.signal)).toBe(false);
    expect(Date.now() - t2).toBeLessThan(35);
  });

  it('hands every fill to the ledger, counts the new ones once across calls, and skips an exact repeat of a trade ID and its text', async () => {
    const { deps, recorded } = rig({ held: ['H'] });
    expect(await deps.record([item('A'), item('H'), item('A')])).toBe(1); // the repeat of A is skipped; H is held already
    expect(await deps.record([item('A'), item('A', '{"trade_id":"A","subaccount":2}'), item('B')])).toBe(1); // A again with other text goes on, not new
    expect(recorded.map((r) => [r.fill.tradeId, r.raw, r.source, r.receivedAtMs])).toEqual([
      ['A', '{"trade_id":"A"}', 'rest', 1_800_000_000_000],
      ['H', '{"trade_id":"H"}', 'rest', 1_800_000_000_000],
      ['A', '{"trade_id":"A","subaccount":2}', 'rest', 1_800_000_000_000],
      ['B', '{"trade_id":"B"}', 'rest', 1_800_000_000_000],
    ]);
    await deps.drained(new AbortController().signal); // a new run: what was handed is forgotten
    expect(await deps.record([item('A')])).toBe(1); // (not held by this fake ledger, which writes nothing)
  });

  it('reads a market live, falls back to the historical endpoint on a 404, gives null on a 404 on both, and throws any other error', async () => {
    const signal = new AbortController().signal;
    const gone = async (): Promise<Market> => {
      throw notFound();
    };
    expect(await rig().deps.market('X', signal)).toBe(market);
    expect(await rig({ live: gone }).deps.market('X', signal)).toBe(market);
    expect(await rig({ live: gone, old: gone }).deps.market('X', signal)).toBeNull();
    const down = async (): Promise<Market> => {
      throw new KalshiHttpError(500, '/markets/X', 'down');
    };
    await expect(rig({ live: down }).deps.market('X', signal)).rejects.toThrow('Kalshi 500');
    await expect(rig({ live: gone, old: down }).deps.market('X', signal)).rejects.toThrow('Kalshi 500');
    const ctl = new AbortController();
    ctl.abort();
    await expect(rig().deps.market('X', ctl.signal)).rejects.toThrow('cancelled');
  });

  it('keeps a result as a market-result record, true only when the ledger added it', async () => {
    const { deps, results } = rig();
    expect(await deps.addResult({ ticker: 'X', settledMs: 5, raw: '{}' })).toBe(true);
    expect(results).toEqual([{ kind: 'market-result', key: 'X', receivedAtMs: 1_800_000_000_000, recordTimeMs: 5, raw: '{}' }]);
    for (const answer of ['repeat', 'changed'] as const) expect(await rig({ added: answer }).deps.addResult({ ticker: 'X', settledMs: 5, raw: '{}' })).toBe(false);
  });
});
