/**
 * Replay sequence 13 (fluffyfiesta's decision 29 point 1; plan step 5): the real core against a scripted fake Kalshi. A resting YES bid placed through the
 * ticket is moved up a cent by Kalshi's amend (a `ticket-amend`), then cancelled: the order gets one amended row (that it is written before the
 * amend is sent is gateway-amend-money.test.ts's), the amend keeps the order's key and order ID, the feed's frame for it raises nothing again, and
 * the cancel gives nothing back, so the day's cost counts the order once, at its largest price. This is the shape of the phase gate's
 * production check. Synthetic data only. See order-replay.test.ts and replay-harness.ts.
 */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDir } from '../temp-dir';
import { startReplayCore, type ReplayCore } from './replay-harness';
import { loadSequence } from './sequence-format';

const tmp = useTempDir('improvedbroccoli-order-replay-13-');
const sequence = (name: string) => loadSequence(path.join(__dirname, 'sequences', name));

let core: ReplayCore | undefined;
let unhandled: unknown[] = [];
const onUnhandled = (e: unknown): void => void unhandled.push(e);

afterEach(async () => {
  process.off('unhandledRejection', onUnhandled);
  process.off('uncaughtException', onUnhandled);
  const c = core;
  core = undefined;
  await c?.stop();
});

async function play(name: string): Promise<ReplayCore> {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUnhandled);
  const c = await startReplayCore({ dir: tmp.dir, lines: sequence(name) });
  core = c;
  await c.player.run({ owner: (act) => c.owner(act), inspect: (e, results) => c.inspect(e, results) });
  return c;
}

const KEY_A = 'a0a0a0a0-0000-4000-8000-00000000000a';
const ORDER_ID = 'b1b1b1b1-0000-4000-8000-000000000001';
const AMEND = `/trade-api/v2/portfolio/events/orders/${ORDER_ID}/amend`;

describe('the order replay 13', () => {
  it('13: a resting bid moved up a cent by amend, then cancelled: one amended row, the key kept, the day counting it once at its largest', async () => {
    const c = await play('13-amend-move-then-cancel.jsonl');
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    // The one amend: the new price, the order's total, its own client order ID, and no new one.
    const amends = c.player.requests.filter((r) => r.method === 'POST' && r.path.split('?')[0] === AMEND);
    expect(amends.map((r) => JSON.parse(r.body ?? 'null') as unknown)).toEqual([{ ticker: 'KXTEST-26NOV20-T50', side: 'bid', price: '0.4100', count: '1.00', client_order_id: KEY_A }]);
    expect(amends[0]?.path).toBe(`${AMEND}?subaccount=0`);
    // The order's rows: the amended one between its accepted and its cancel, at its largest price, and the cancel's.
    const ledger = c.ledger as unknown as {
      orderSteps(key: string): Promise<{ kind: string; yesPrice?: number; count?: number }[]>;
      getOrder(key: string): Promise<{ countedCost: number; countedFee: number; largestPaid: number; localDate: string } | undefined>;
      dayCost(localDate: string, subaccount: number): Promise<number>;
    };
    const steps = await ledger.orderSteps(KEY_A);
    expect(steps.map((s) => s.kind)).toEqual(['committed', 'accepted', 'amended', 'cancel-asked', 'canceled']);
    expect(steps[2]).toMatchObject({ yesPrice: 4100, count: 100 });
    // The day's cost: the order once, at $0.41 and its fee (the cancel gives nothing back once it has an amended row).
    const held = await ledger.getOrder(KEY_A);
    expect(held).toMatchObject({ largestPaid: 4100, countedCost: 410_000 });
    expect(await ledger.dayCost(held?.localDate ?? '', 0)).toBe((held?.countedCost ?? 0) + (held?.countedFee ?? 0));
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});
