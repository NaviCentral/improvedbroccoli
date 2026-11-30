/**
 * Replay sequence 12 (fluffyfiesta's decision 28 point 4): the real core against a scripted fake Kalshi. A resting YES bid sent through the ticket with post-only
 * off (the `ticket-place` message's `postOnly: false`) at a price that crosses the best ask: the gateway sends it good-till-canceled without
 * `post_only` (no `would-cross` refusal, no 3-tick check), Kalshi fills it at once, and the ledger records the fill (the feed's copy; the fill
 * catch-up's REST copy is a repeat). Synthetic data only. See order-replay.test.ts and replay-harness.ts.
 */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDir } from '../temp-dir';
import { startReplayCore, type ReplayCore } from './replay-harness';
import { loadSequence } from './sequence-format';

const tmp = useTempDir('improvedbroccoli-order-replay-12-');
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

/** The first order key the harness draws (ORDER_KEYS[0]), and the Kalshi order ID the sequence gives the order. */
const KEY_A = 'a0a0a0a0-0000-4000-8000-00000000000a';
const ORDER_ID = 'b1b1b1b1-0000-4000-8000-000000000012';
const CREATE = '/trade-api/v2/portfolio/events/orders';

/** Every request the core made, as "METHOD path" (without the query), in order. */
const made = (c: ReplayCore): string[] => c.player.requests.map((r) => `${r.method} ${r.path.split('?')[0]}`);

describe('the order replay 12', () => {
  it('12: a resting bid with post-only off that crosses the ask is sent without post_only, fills at once, and the ledger records the fill', async () => {
    const c = await play('12-not-post-only-crosses.jsonl');
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    // The one create: the resting order's options, its own limit, and no `post_only` key at all (the order client sends it only when on).
    const creates = c.player.requests.filter((r) => r.method === 'POST' && r.path === CREATE).map((r) => JSON.parse(r.body ?? 'null') as Record<string, unknown>);
    expect(creates).toHaveLength(1);
    expect(creates[0]).toEqual({
      ticker: 'KXTEST-26NOV20-T50',
      side: 'bid',
      count: '1.00',
      price: '0.4700',
      time_in_force: 'good_till_canceled',
      self_trade_prevention_type: 'taker_at_cross',
      client_order_id: KEY_A,
      cancel_order_on_pause: true,
      order_group_id: 'c0c0c0c0-0000-4000-8000-0000000000c1',
      subaccount: 0,
    });
    expect(Object.hasOwn(creates[0] ?? {}, 'post_only')).toBe(false);
    // Never a cancel, a lookup or a second send; the place was not refused would-cross.
    expect(made(c).filter((x) => x.startsWith('DELETE '))).toEqual([]);
    expect(c.control.posted.filter((m) => m.type === 'diagnostic' && m.detail.includes('would-cross'))).toEqual([]);
    // The order's steps, once each: committed, accepted (the create's answer), executed (the feed's user_orders frame).
    const ledger = c.ledger as unknown as { orderSteps(key: string): Promise<{ kind: string; orderId?: string }[]> };
    const steps = await ledger.orderSteps(KEY_A);
    expect(steps.map((s) => s.kind)).toEqual(['committed', 'accepted', 'executed']);
    expect(steps.slice(1).map((s) => s.orderId)).toEqual([ORDER_ID, ORDER_ID]);
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});
