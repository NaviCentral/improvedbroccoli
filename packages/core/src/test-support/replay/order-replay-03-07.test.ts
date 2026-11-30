/**
 * Replay sequences 03 and 07 (step 10c-ii, KaDesk's decision 48 point 7): the real core against a scripted fake Kalshi, through the one-action Close.
 * Synthetic data only. See order-replay.test.ts and replay-harness.ts.
 *  - 03 immediate-close-filled-before-answer: a held position closed with the Close; the close's fill and `user_orders` frames arrive before the
 *    create's answer; the fill is held once and the position is not flipped.
 *  - 07 one-action-close-put-back: a improvedbroccoli closing order rests on the far side; the Close cancels it, its close fills nothing, the put-back is
 *    offered and `act put-back` places it again through the gateway.
 */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDir } from '../temp-dir';
import { startReplayCore, type ReplayCore } from './replay-harness';
import { loadSequence } from './sequence-format';

const tmp = useTempDir('improvedbroccoli-order-replay-0307-');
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

/** Every request the fake Kalshi saw, as `METHOD path` without the query, in order. */
const calls = (c: ReplayCore): string[] => c.player.requests.map((r) => `${r.method} ${r.path.split('?')[0]}`);
const CREATE = 'POST /trade-api/v2/portfolio/events/orders';

describe('order replay 03 and 07 (the one-action Close)', () => {
  it('03: the close fills before the create is answered; the fill is held once and nothing flips', async () => {
    const c = await play('03-immediate-close-filled-before-answer.jsonl');
    // The sequence's own expectations (the Close's answer, the order and the fill in the ledger, the requests) held: no failures.
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    // Exactly one create (the close, sent once; its answer after the feed's frames did not send it again) and never a cancel.
    expect(calls(c).filter((x) => x === CREATE)).toHaveLength(1);
    expect(calls(c).filter((x) => x.startsWith('DELETE '))).toEqual([]);
    // The fill came from the feed before the answer, and the core recorded it once.
    expect(c.control.posted.filter((m) => m.type === 'diagnostic' && m.detail.includes('ledger: a fill recorded'))).toHaveLength(1);
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('07: the Close cancels the closing order, its close fills nothing, the put-back is offered and placed again', async () => {
    const c = await play('07-one-action-close-put-back.jsonl');
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    // Three creates (the resting order, the close, the put-back) and one cancel (improvedbroccoli's own order, by its order ID); no bid is ever sent.
    const made = calls(c);
    expect(made.filter((x) => x === CREATE)).toHaveLength(3);
    expect(made.filter((x) => x.startsWith('DELETE '))).toEqual(['DELETE /trade-api/v2/portfolio/events/orders/ord-0007-rest']);
    // The order of the three creates: the resting order, then the close, then the put-back (the sequence's `req` lines check each body).
    const creates = c.player.requests.filter((r) => `${r.method} ${r.path.split('?')[0]}` === CREATE).map((r) => (JSON.parse(r.body ?? '{}') as { client_order_id?: string }).client_order_id);
    expect(creates).toEqual(['a0a0a0a0-0000-4000-8000-00000000000a', 'a0a0a0a0-0000-4000-8000-00000000000b', 'a0a0a0a0-0000-4000-8000-00000000000c']);
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});
