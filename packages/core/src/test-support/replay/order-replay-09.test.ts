/**
 * Replay sequence 09 (step 12b, KaDesk's decisions 54 point 2, 56 point 2 and 57 points 1 and 2): the real core against a scripted fake Kalshi, with main's
 * `keys` message naming subaccount 1, so the core trades there. Synthetic data only. The run is sequence 06's (a resting bid through the ticket, then the
 * kill switch's sweep) with the account named everywhere it must be: the held order group is read in subaccount 1 (Kalshi: not found), another is made
 * there (at exchange index 0), the place reads the positions and the resting orders of subaccount 1 and its netting entry (the primary account's is ON,
 * subaccount 1's is OFF, so the order in a new event passes only on subaccount 1's entry), the create carries `subaccount: 1`, and the sweep's resting
 * list names subaccount 1.
 */
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTempDir } from '../temp-dir';
import { startReplayCore, type ReplayCore } from './replay-harness';
import { loadSequence } from './sequence-format';

const tmp = useTempDir('improvedbroccoli-order-replay-09-');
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
/** The order group main holds at the start: it is not in subaccount 1, so Kalshi answers its read 404 (`order_group_not_found`). */
const HELD_GROUP = 'c0c0c0c0-0000-4000-8000-0000000000c0';

async function play(name: string): Promise<ReplayCore> {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUnhandled);
  const c = await startReplayCore({ dir: tmp.dir, lines: sequence(name), subaccount: 1, groups: [HELD_GROUP] });
  core = c;
  await c.player.run({
    owner: (act) => {
      // As sequence 06: the market's window watches its book while the ticket is open.
      if (act.do === 'subscribe' && act.ticker !== undefined) {
        c.port.send({ type: 'live-subscribe', id: LIVE_ID, ticker: act.ticker, periodMinutes: 1, book: true, bars: false, record: false } as unknown as Sent);
      }
      return c.owner(act);
    },
    inspect: (e, results) => c.inspect(e, results),
  });
  return c;
}

/** The window closes its market before the core stops (as sequence 06 does): no ticket poll comes during the shutdown. */
async function closeWindow(c: ReplayCore): Promise<void> {
  const s = c.player.results.get('s') as { subscription?: number } | undefined;
  if (s?.subscription !== undefined) c.port.send({ type: 'ticket-unsubscribe', id: s.subscription } as unknown as Sent);
  c.port.send({ type: 'live-unsubscribe', id: LIVE_ID } as unknown as Sent);
  await vi.advanceTimersByTimeAsync(0);
}

// The day's reads start at the local date's start, so their `min_ts` depends on the time zone the tests run in (CI's is UTC): blanked here,
// the rest of each path pinned (the order check still names no account).
const route = (r: { method: string; path: string }): string => `${r.method} ${r.path.replace(/min_ts=\d+/, 'min_ts=<day>')}`;
const BASE = '/trade-api/v2';
const POSITIONS = `GET ${BASE}/portfolio/positions?event_ticker=KXTEST-26NOV20&subaccount=1`;
const RESTING = `GET ${BASE}/portfolio/orders?status=resting&limit=1000&subaccount=1`;

describe('replay sequence 09: the core trades in subaccount 1', () => {
  it('names subaccount 1 in the group read and make, the place and its reads, the netting entry used and the sweep', async () => {
    const c = await play('09-subaccount-place-and-sweep.jsonl');
    // The requests in order: the start-up's (the held group read in subaccount 1, 404, then the new group made there; the order check names no account),
    // the ticket's market and positions reads, the place's reads (the netting entries of every account, then subaccount 1's positions and resting
    // orders) and its create, the sweep's two rounds (its resting list names subaccount 1; one batched cancel) and the minute's.
    expect(c.player.requests.map(route)).toEqual([
      `GET ${BASE}/exchange/status`,
      `GET ${BASE}/portfolio/order_groups/${HELD_GROUP}?subaccount=1`, // the held group, read in subaccount 1: 404 order_group_not_found
      `GET ${BASE}/portfolio/orders?min_ts=<day>&limit=1000`, // the order check, asked at the start (answered at 30 s): every account's orders
      `GET ${BASE}/portfolio/fills?min_ts=<day>&limit=1000`, // the fill catch-up's first read, asked at the start (answered at 60 s)
      `POST ${BASE}/portfolio/order_groups/create`, // the new group, 40 ms on: {contracts_limit, subaccount: 1, exchange_index: 0}
      `GET ${BASE}/historical/cutoff`,
      `GET ${BASE}/markets/KXTEST-26NOV20-B50`, // the ticket opens
      POSITIONS,
      `GET ${BASE}/portfolio/subaccounts/netting`, // the place's reads
      `GET ${BASE}/exchange/status`,
      `GET ${BASE}/markets/KXTEST-26NOV20-B50`,
      `GET ${BASE}/exchange/user_data_timestamp`,
      POSITIONS,
      RESTING,
      `GET ${BASE}/portfolio/orders?event_ticker=KXTEST-26NOV20&status=resting&limit=1000&subaccount=1`,
      `GET ${BASE}/markets/KXTEST-26NOV20-B50`,
      `GET ${BASE}/events/KXTEST-26NOV20?with_nested_markets=true`,
      `GET ${BASE}/series/KXTEST`,
      `GET ${BASE}/series/fee_changes?series_ticker=KXTEST&show_historical=true`,
      `GET ${BASE}/events/fee_changes?event_ticker=KXTEST-26NOV20&limit=1000`,
      `POST ${BASE}/portfolio/events/orders`, // the create, with subaccount 1
      POSITIONS,
      POSITIONS,
      POSITIONS,
      `GET ${BASE}/exchange/user_data_timestamp`, // sweep round 1
      RESTING,
      `DELETE ${BASE}/portfolio/events/orders/batched`,
      POSITIONS,
      `GET ${BASE}/exchange/user_data_timestamp`, // sweep round 2
      RESTING,
      POSITIONS,
      POSITIONS,
      POSITIONS,
      `GET ${BASE}/exchange/status`, // the minute's
      `GET ${BASE}/historical/cutoff`,
      POSITIONS,
    ]);
    // The bodies, checked by the sequence's lines and again here: the group's make and the order's create name subaccount 1, and nothing names 0.
    const bodyOf = (method: string, p: string): unknown => JSON.parse(c.player.requests.find((r) => r.method === method && r.path === `${BASE}${p}`)?.body ?? 'null');
    expect(bodyOf('POST', '/portfolio/order_groups/create')).toEqual({ contracts_limit: 3, subaccount: 1, exchange_index: 0 });
    expect(bodyOf('POST', '/portfolio/events/orders')).toMatchObject({ ticker: 'KXTEST-26NOV20-B50', side: 'bid', subaccount: 1 });
    // The order is in an event the account holds no position in, and the primary account's netting entry is ON: it was placed on subaccount 1's entry.
    expect(c.player.results.get('a')).toMatchObject({ kind: 'placed' });
    // The press (main's `kill` with id 1) is answered once, with its id, after the sweep begun for it ended done (decision 43).
    expect(c.control.posted.filter((m) => m.type === 'kill-swept')).toEqual([{ type: 'kill-swept', id: 1 }]);
    await closeWindow(c);
    expect(c.player.failures).toEqual([]);
    c.player.assertClean();
    // Every request the core made had a scripted line.
    expect(c.player.requests.filter((r) => !r.matched)).toEqual([]);
    await c.stop();
    core = undefined;
    expect(c.exits).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});
