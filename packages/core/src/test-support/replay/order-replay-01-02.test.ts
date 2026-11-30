/**
 * Replay sequences 01 and 02 (step 10c-ii, KaDesk's decision 48 point 7): the real core against a scripted fake Kalshi, as order-replay.test.ts does for
 * the start-up. 01: a resting bid placed through the ticket with the private feed's order frame arriving before the create's answer. 02: a
 * resting bid and its cancel. Synthetic data only.
 */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDir } from '../temp-dir';
import { startReplayCore, type ReplayCore } from './replay-harness';
import { loadSequence } from './sequence-format';

const tmp = useTempDir('improvedbroccoli-order-replay-0102-');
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

/** The first order key the harness draws (ORDER_KEYS[0]), and the Kalshi order ID the sequences give the first order. */
const KEY_A = 'a0a0a0a0-0000-4000-8000-00000000000a';
const ORDER_ID_1 = 'b1b1b1b1-0000-4000-8000-000000000001';

/** Every request the core made, as "METHOD path" (without the query), in order. */
const made = (c: ReplayCore): string[] => c.player.requests.map((r) => `${r.method} ${r.path.split('?')[0]}`);

describe('the order replays 01 and 02', () => {
  it('01: a resting bid placed through the ticket, the private feed telling of it before the create answers', async () => {
    const c = await play('01-place-feed-beats-answer.jsonl');
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    // The requests, in order: the start-up's, then the place's reads (the gateway's, then the fee's), the one create, and the 60 s reads.
    expect(made(c)).toEqual([
      'GET /trade-api/v2/exchange/status', // the pause marker, at the start
      'POST /trade-api/v2/portfolio/order_groups/create',
      'GET /trade-api/v2/portfolio/orders', // the order check, 30 s on
      'GET /trade-api/v2/historical/cutoff',
      'GET /trade-api/v2/portfolio/subaccounts/netting', // the place, at 40 s
      'GET /trade-api/v2/exchange/status',
      'GET /trade-api/v2/markets/KXTEST-26NOV20-T50',
      'GET /trade-api/v2/exchange/user_data_timestamp',
      'GET /trade-api/v2/portfolio/positions',
      'GET /trade-api/v2/portfolio/orders', // the account's resting orders
      'GET /trade-api/v2/portfolio/orders', // the event's resting orders
      'GET /trade-api/v2/markets/KXTEST-26NOV20-T50', // the fee's market read
      'GET /trade-api/v2/events/KXTEST-26NOV20',
      'GET /trade-api/v2/series/KXTEST',
      'GET /trade-api/v2/series/fee_changes',
      'GET /trade-api/v2/events/fee_changes',
      'POST /trade-api/v2/portfolio/events/orders', // the one create
      'GET /trade-api/v2/exchange/status', // 60 s on
      'GET /trade-api/v2/portfolio/fills',
      'GET /trade-api/v2/historical/cutoff',
    ]);
    // The order is held once, its steps once each: committed, then accepted (the feed's, which the create's answer then repeated).
    const ledger = c.ledger as unknown as { orderSteps(key: string): Promise<{ kind: string; orderId?: string; atMs: number }[]> };
    const steps = await ledger.orderSteps(KEY_A);
    expect(steps.map((s) => s.kind)).toEqual(['committed', 'accepted']);
    expect(steps[1]?.orderId).toBe(ORDER_ID_1);
    // The kept `accepted` step is the feed's (written at 40.75 s), not the create's answer (40.8 s): the frame did beat the answer.
    expect(steps[1]?.atMs).toBeGreaterThanOrEqual(1795112500700);
    expect(steps[1]?.atMs).toBeLessThan(1795112500800);
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('02: a resting bid, then its cancel: one cancel sent, the order canceled, the feed telling of it again changing nothing', async () => {
    const c = await play('02-cancel.jsonl');
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    // The same place as 01's, then the one cancel (a DELETE by the Kalshi order ID, never the batch route), then the 60 s reads.
    const requests = made(c);
    expect(requests.filter((r) => r.startsWith('POST /trade-api/v2/portfolio/events/orders'))).toEqual(['POST /trade-api/v2/portfolio/events/orders']);
    expect(requests.filter((r) => r.startsWith('DELETE '))).toEqual([`DELETE /trade-api/v2/portfolio/events/orders/${ORDER_ID_1}`]);
    expect(requests.indexOf(`DELETE /trade-api/v2/portfolio/events/orders/${ORDER_ID_1}`)).toBe(requests.indexOf('POST /trade-api/v2/portfolio/events/orders') + 1);
    const cancel = c.player.requests.find((r) => r.method === 'DELETE');
    expect(cancel?.path).toBe(`/trade-api/v2/portfolio/events/orders/${ORDER_ID_1}?market_ticker=KXTEST-26NOV20-T50`);
    // The order's steps, once each: the cancel's answer wrote `canceled`, and the feed's canceled frame repeated it.
    const ledger = c.ledger as unknown as { orderSteps(key: string): Promise<{ kind: string; orderId?: string }[]> };
    const steps = await ledger.orderSteps(KEY_A);
    expect(steps.map((s) => s.kind)).toEqual(['committed', 'accepted', 'cancel-asked', 'canceled']);
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});
