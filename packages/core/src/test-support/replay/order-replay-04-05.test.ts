/**
 * Replay sequences 04 and 05 (step 10c-ii, KaDesk's decision 48 point 7): the real core against a scripted fake Kalshi (replay-harness.ts). Synthetic data only.
 *  - 04 unknown-outcome-looked-up-and-resent: a create whose answer is lost is looked up, found absent and sent again once with the same client order ID.
 *  - 05 lost-connection-missed-fill-catchup: the private socket drops, an order fills while it is down, and the fill catch-up and the order check read it over REST.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDir } from '../temp-dir';
import { startReplayCore, type ReplayCore } from './replay-harness';
import { loadSequence } from './sequence-format';

const tmp = useTempDir('improvedbroccoli-order-replay-0405-');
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
  // Each sequence runs on its own data directory: the ledger file of one must not be the start of the next.
  const dir = path.join(tmp.dir, name.replace(/\.jsonl$/, ''));
  mkdirSync(dir, { recursive: true });
  const c = await startReplayCore({ dir, lines: sequence(name) });
  core = c;
  await c.player.run({ owner: (act) => c.owner(act), inspect: (e, results) => c.inspect(e, results) });
  return c;
}

const requestLine = (r: { method: string; path: string }): string => `${r.method} ${r.path.split('?')[0]}`;

describe('replay sequence 04: an unknown outcome is looked up and resent', () => {
  it('looks the order up after its lost answer, finds nothing, sends it again with the same client order ID, and never a third time', async () => {
    const c = await play('04-unknown-outcome-looked-up-and-resent.jsonl');
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    // Exactly two creates, one client order ID: the first lost, the second accepted.
    const creates = c.player.requests.filter((r) => requestLine(r) === 'POST /trade-api/v2/portfolio/events/orders');
    expect(creates).toHaveLength(2);
    const keys = creates.map((r) => (JSON.parse(r.body ?? '{}') as { client_order_id?: string }).client_order_id);
    expect(keys).toEqual(['a0a0a0a0-0000-4000-8000-00000000000a', 'a0a0a0a0-0000-4000-8000-00000000000a']);
    // The lookup read the day's orders of the market by ticker between the two creates.
    const firstCreate = c.player.requests.indexOf(creates[0]!);
    const secondCreate = c.player.requests.indexOf(creates[1]!);
    const between = c.player.requests.slice(firstCreate + 1, secondCreate).map((r) => `${r.method} ${r.path}`);
    expect(between.some((p) => p.startsWith('GET /trade-api/v2/portfolio/orders?') && p.includes('ticker=KXTEST-26JAN01-T50'))).toBe(true);
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});

describe('replay sequence 05: a fill missed while the private socket was down is caught up over REST', () => {
  it('reads the fill and the executed order over REST after the reconnect, and holds the fill once, from REST', async () => {
    const c = await play('05-lost-connection-missed-fill-catchup.jsonl');
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    const lines = c.player.requests.map(requestLine);
    // One create only; no second send for the order that filled.
    expect(lines.filter((l) => l === 'POST /trade-api/v2/portfolio/events/orders')).toHaveLength(1);
    // The fills were first read after the private socket was lost (40 s on) and before the start-up's own first round (60 s on): the read that
    // found the fill was the reconnect's, not the minute's.
    const startsAt = c.player.startsAt;
    const firstFillsRead = c.player.requests.find((r) => requestLine(r) === 'GET /trade-api/v2/portfolio/fills');
    expect(firstFillsRead).toBeDefined();
    expect(firstFillsRead!.t).toBeGreaterThanOrEqual(startsAt + 40_000);
    expect(firstFillsRead!.t).toBeLessThan(startsAt + 60_000);
    // The ledger holds the fill once, and it came from REST.
    const held = await c.ledger.fillsSince(0);
    expect(held.map((f) => f.tradeId)).toEqual(['trade-kd-0001']);
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});
