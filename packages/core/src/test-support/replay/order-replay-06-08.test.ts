/**
 * Replay sequences 06 and 08 (step 10c-ii, KaDesk's decision 48 point 7): the real core against a scripted fake Kalshi, one sequence each. Synthetic data
 * only. 06: the kill switch's sweep cancels improvedbroccoli's resting order and never names an outside one. 08: an order placed elsewhere shows up on the
 * private feed, Kalshi's read of it answers 404 first, and it is added once as placed elsewhere.
 */
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTempDir } from '../temp-dir';
import { startReplayCore, type ReplayCore } from './replay-harness';
import { loadSequence } from './sequence-format';

const tmp = useTempDir('improvedbroccoli-order-replay-06-08-');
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

type Sent = Parameters<ReplayCore['port']['send']>[0];
const LIVE_ID = 9001;

async function play(name: string): Promise<ReplayCore> {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUnhandled);
  const c = await startReplayCore({ dir: tmp.dir, lines: sequence(name) });
  core = c;
  await c.player.run({
    owner: (act) => {
      // The ticket watches a market's book only while a place is under way, and the gateway trades only on a live book. So an owner who opens a market
      // (the `subscribe` act) has the market's window watch its book too: a live subscription with a book and no bars, as the market panel makes.
      if (act.do === 'subscribe' && act.ticker !== undefined) {
        c.port.send({ type: 'live-subscribe', id: LIVE_ID, ticker: act.ticker, periodMinutes: 1, book: true, bars: false, record: false } as unknown as Sent);
      }
      return c.owner(act);
    },
    inspect: (e, results) => c.inspect(e, results),
  });
  return c;
}

/**
 * The window closes its market before the core stops: the ticket's subscription polls the event's positions every 5 s while it is open, and a poll
 * that comes during the shutdown would need a scripted answer of its own. (The `subscribe` act's result is the subscription's id.)
 */
async function closeWindow(c: ReplayCore): Promise<void> {
  const s = c.player.results.get('s') as { subscription?: number } | undefined;
  if (s?.subscription !== undefined) c.port.send({ type: 'ticket-unsubscribe', id: s.subscription } as unknown as Sent);
  c.port.send({ type: 'live-unsubscribe', id: LIVE_ID } as unknown as Sent);
  await vi.advanceTimersByTimeAsync(0);
}

const route = (r: { method: string; path: string }): string => `${r.method} ${r.path.split('?')[0]}`;
const BASE = '/trade-api/v2';
const POSITIONS = `GET ${BASE}/portfolio/positions`;

async function endClean(c: ReplayCore): Promise<void> {
  expect(c.player.failures).toEqual([]);
  c.player.assertClean();
  // Every request the core made had a scripted line.
  expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
  await c.stop();
  core = undefined;
  expect(c.exits).toEqual([]);
  expect(unhandled).toEqual([]);
}

describe('replay sequence 06: the kill switch sweep leaves an outside order alone', () => {
  it("cancels improvedbroccoli's resting order in one batch and never names the outside order", async () => {
    const c = await play('06-kill-switch-sweep-leaves-outside-order.jsonl');
    // The requests in order: the start-up's, the ticket's market and positions reads, the place's reads and its create, the sweep's two rounds (the
    // clock, the resting list, one batched cancel; then the clock and the list again, which ends it), and the minute's.
    expect(c.player.requests.map(route)).toEqual([
      `GET ${BASE}/exchange/status`,
      `POST ${BASE}/portfolio/order_groups/create`,
      `GET ${BASE}/portfolio/orders`, // the order check
      `GET ${BASE}/historical/cutoff`,
      `GET ${BASE}/markets/KXTEST-26NOV20-B50`, // the ticket opens
      POSITIONS,
      `GET ${BASE}/portfolio/subaccounts/netting`, // the place's reads
      `GET ${BASE}/exchange/status`,
      `GET ${BASE}/markets/KXTEST-26NOV20-B50`,
      `GET ${BASE}/exchange/user_data_timestamp`,
      POSITIONS,
      `GET ${BASE}/portfolio/orders`,
      `GET ${BASE}/portfolio/orders`,
      `GET ${BASE}/markets/KXTEST-26NOV20-B50`,
      `GET ${BASE}/events/KXTEST-26NOV20`,
      `GET ${BASE}/series/KXTEST`,
      `GET ${BASE}/series/fee_changes`,
      `GET ${BASE}/events/fee_changes`,
      `POST ${BASE}/portfolio/events/orders`, // the create
      POSITIONS,
      POSITIONS,
      POSITIONS,
      `GET ${BASE}/exchange/user_data_timestamp`, // sweep round 1
      `GET ${BASE}/portfolio/orders`,
      `DELETE ${BASE}/portfolio/events/orders/batched`,
      POSITIONS,
      `GET ${BASE}/exchange/user_data_timestamp`, // sweep round 2
      `GET ${BASE}/portfolio/orders`,
      POSITIONS,
      POSITIONS,
      POSITIONS,
      `GET ${BASE}/exchange/status`, // the minute's
      `GET ${BASE}/portfolio/fills`,
      `GET ${BASE}/historical/cutoff`,
      POSITIONS,
    ]);
    // The press (main's `kill` with id 1) is answered once, with its id, after the sweep begun for it ended done (decision 43).
    expect(c.control.posted.filter((m) => m.type === 'kill-swept')).toEqual([{ type: 'kill-swept', id: 1 }]);
    await closeWindow(c);
    await endClean(c);
  });
});

describe('replay sequence 08: an order placed elsewhere, Kalshi finds it on the second read', () => {
  it("reads it again after the 404, adds it once as placed elsewhere and never as improvedbroccoli's", async () => {
    const c = await play('08-order-placed-elsewhere-404-first.jsonl');
    // The start-up's, then the order's read twice (404, then found) and, once it is found, what pricing it takes. Nothing is sent: no create, no cancel.
    const order = `GET ${BASE}/portfolio/orders/d1d1d1d1-0000-4000-8000-0000000000c1`;
    expect(c.player.requests.map(route)).toEqual([
      `GET ${BASE}/exchange/status`,
      `POST ${BASE}/portfolio/order_groups/create`,
      `GET ${BASE}/portfolio/orders`,
      `GET ${BASE}/historical/cutoff`,
      order, // 404
      order, // found, 5 s later
      `GET ${BASE}/markets/KXTEST-26NOV20-B70`,
      `GET ${BASE}/events/KXTEST-26NOV20`,
      `GET ${BASE}/series/KXTEST`,
      `GET ${BASE}/series/fee_changes`,
      `GET ${BASE}/events/fee_changes`,
    ]);
    await endClean(c);
  });
});
