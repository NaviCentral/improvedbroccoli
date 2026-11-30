/**
 * Replay sequence 11 (Kenning's decisions 6 and 39): the real core against a scripted fake Kalshi, with one order group for each of two exchange indexes
 * (0 and 3; the harness's `orderGroupIndexes`). A resting bid on an index-3 market carries the index-3 group, and one on an index-0 market carries
 * the index-0 group. Synthetic data only.
 */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDir } from '../temp-dir';
import { startReplayCore, type ReplayCore } from './replay-harness';
import { loadSequence } from './sequence-format';

const tmp = useTempDir('improvedbroccoli-order-replay-11-');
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

async function play(name: string, orderGroupIndexes: readonly number[]): Promise<ReplayCore> {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUnhandled);
  const c = await startReplayCore({ dir: tmp.dir, lines: sequence(name), orderGroupIndexes });
  core = c;
  await c.player.run({ owner: (act) => c.owner(act), inspect: (e, results) => c.inspect(e, results) });
  return c;
}

/** The groups the sequence's creates answer with (index 0's, then index 3's). */
const GROUP_0 = 'c0c0c0c0-0000-4000-8000-0000000000c1';
const GROUP_3 = 'c0c0c0c0-0000-4000-8000-0000000000c3';

/** Every request the core made, as "METHOD path" (without the query), in order. */
const made = (c: ReplayCore): string[] => c.player.requests.map((r) => `${r.method} ${r.path.split('?')[0]}`);

describe('the order replay 11', () => {
  it('11: a group on index 0 and one on index 3, each resting order carrying the group of its own market\'s index', async () => {
    const c = await play('11-order-groups-per-index.jsonl', [0, 3]);
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    // The requests, in order: the start's (the status, then one create for each index), the order check, the two places (each: the gateway's reads, the fee's, the one create), and the 60 s reads.
    const place = (ticker: string, event: string, series: string): string[] => [
      'GET /trade-api/v2/portfolio/subaccounts/netting',
      'GET /trade-api/v2/exchange/status',
      `GET /trade-api/v2/markets/${ticker}`,
      'GET /trade-api/v2/exchange/user_data_timestamp',
      'GET /trade-api/v2/portfolio/positions',
      'GET /trade-api/v2/portfolio/orders', // the account's resting orders
      'GET /trade-api/v2/portfolio/orders', // the event's resting orders
      `GET /trade-api/v2/markets/${ticker}`, // the fee's market read
      `GET /trade-api/v2/events/${event}`,
      `GET /trade-api/v2/series/${series}`,
      'GET /trade-api/v2/series/fee_changes',
      'GET /trade-api/v2/events/fee_changes',
      'POST /trade-api/v2/portfolio/events/orders',
    ];
    expect(made(c)).toEqual([
      'GET /trade-api/v2/exchange/status', // the pause marker, at the start
      'POST /trade-api/v2/portfolio/order_groups/create', // index 0
      'POST /trade-api/v2/portfolio/order_groups/create', // index 3
      'GET /trade-api/v2/portfolio/orders', // the order check, 30 s on
      'GET /trade-api/v2/historical/cutoff',
      ...place('KXTEST3-26NOV20-T50', 'KXTEST3-26NOV20', 'KXTEST3'), // 40 s: the index-3 market
      ...place('KXTEST-26NOV20-T50', 'KXTEST-26NOV20', 'KXTEST'), // 50 s: the index-0 market
      'GET /trade-api/v2/exchange/status', // 60 s on
      'GET /trade-api/v2/portfolio/fills',
      'GET /trade-api/v2/historical/cutoff',
    ]);
    // The two creates name their own index, in the order the indexes were given.
    const creates = c.player.requests.filter((r) => r.method === 'POST' && r.path.split('?')[0] === '/trade-api/v2/portfolio/order_groups/create');
    expect(creates.map((r) => JSON.parse(r.body ?? 'null'))).toEqual([
      { contracts_limit: 3, subaccount: 0, exchange_index: 0 },
      { contracts_limit: 3, subaccount: 0, exchange_index: 3 },
    ]);
    // The core told main of each group with its index (main saves it beside the ID), once each.
    const reports = c.control.posted.flatMap((m) => (m.type === 'order-group' ? [{ id: m.id, exchangeIndex: m.exchangeIndex }] : []));
    expect(reports).toEqual([
      { id: GROUP_0, exchangeIndex: 0 },
      { id: GROUP_3, exchangeIndex: 3 },
    ]);
    // Each resting order carries the group of its own market's index.
    const orders = c.player.requests.filter((r) => r.method === 'POST' && r.path === '/trade-api/v2/portfolio/events/orders').map((r) => JSON.parse(r.body ?? 'null') as { ticker: string; order_group_id: string });
    expect(orders.map((o) => [o.ticker, o.order_group_id])).toEqual([
      ['KXTEST3-26NOV20-T50', GROUP_3],
      ['KXTEST-26NOV20-T50', GROUP_0],
    ]);
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});
