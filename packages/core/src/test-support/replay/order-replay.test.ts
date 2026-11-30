/**
 * The replay tests (step 10c-i, KaDesk's decision 48 point 7): the real core against a scripted fake Kalshi (replay-harness.ts), one sequence at a time
 * (sequences/NN-name.jsonl). Synthetic data only. The smoke test: the core starts, both feeds connect, every REST request it makes at start is
 * answered by a scripted line, and it shuts down clean.
 */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDir } from '../temp-dir';
import { startReplayCore, type ReplayCore } from './replay-harness';
import { loadSequence } from './sequence-format';

const tmp = useTempDir('improvedbroccoli-order-replay-');
const sequence = (name: string) => loadSequence(path.join(__dirname, 'sequences', name));

/** The group main holds at start (the harness's `groups`): 00's one raise from 2 to 3 contracts. */
const HELD_GROUP = 'c0c0c0c0-0000-4000-8000-0000000000c0';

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

async function play(name: string, groups?: string[]): Promise<ReplayCore> {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUnhandled);
  const c = await startReplayCore({ dir: tmp.dir, lines: sequence(name), ...(groups === undefined ? {} : { groups }) });
  core = c;
  await c.player.run({ owner: (act) => c.owner(act), inspect: (e, results) => c.inspect(e, results) });
  return c;
}

describe('the replay smoke test (sequence 00, the start-up)', () => {
  it('starts the real core, answers every request it makes at start from the script, and stops clean', async () => {
    const c = await play('00-start.jsonl', [HELD_GROUP]);
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    // Every request the core made had a scripted line, and these are all of them: the start-up makes no other call.
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    expect(c.player.requests.map((r) => `${r.method} ${r.path.split('?')[0]}`)).toEqual([
      'GET /trade-api/v2/exchange/status', // the pause marker, at the start (and each minute after)
      'GET /trade-api/v2/portfolio/order_groups/' + HELD_GROUP, // the held group's one read: a limit of 2 contracts, the old one
      'GET /trade-api/v2/portfolio/orders', // the order check, asked at the start (answered at 30 s)
      'GET /trade-api/v2/portfolio/fills', // the fill catch-up's first read, asked at the start (answered at 60 s)
      'PUT /trade-api/v2/portfolio/order_groups/' + HELD_GROUP + '/limit', // the raise to 3 contracts (KaDesk's decision 63), made once the group's read is answered
      'GET /trade-api/v2/historical/cutoff',
      'GET /trade-api/v2/historical/cutoff',
      'GET /trade-api/v2/exchange/status', // the minute's
    ]);
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});
