import { describe, expect, it } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { ExchangeStatus } from '../kalshi/client';
import type { CreateOutcome } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { MarketFee } from '../ledger/order-fee';
import type { OrderCommitInput, OrderCommitResult } from '../ledger/types';
import { CLOCK_LIMIT_MS, createGateway, READ_DEADLINE_MS, type GatewayLedger, type GatewayOptions, type GatewayRefusal } from './gateway';

/** The gateway's checks 5 to 7: Kalshi's state at each order (docs/order-entry.md, "As built (step 9c-i)"): the pauses, the netting setting and the clock. */

const MULTIPLIER: ExactDecimal = (() => {
  const m = parseExactDecimal('0.07');
  if (m === null) throw new Error('test setup: the multiplier did not parse');
  return m;
})();

const NOW = 1_800_000_000_000;
const TODAY = '2026-11-18';
const KEY = '11111111-2222-4333-8444-555555555555';

const GOOD = { ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 100, count: 100 } as const;

function marketOf(ticker: string, extra: Record<string, unknown> = {}): Market {
  return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }], ...extra } as unknown as Market;
}

const ACTIVE: ExchangeStatus = { exchangeActive: true, tradingActive: true, shards: [] };

type NettingEntries = Awaited<ReturnType<GatewayOptions['netting']>>;

/** The default netting answer: one entry with no shard, off. */
const NETTING_OFF: NettingEntries = [{ exchangeIndex: null, enabled: false }];

/** The event's positions when the account already holds one in it (so netting's "new event" refusal doesn't apply). */
const HELD = { markets: [{ ticker: 'KXTEST-2', position: 100 }], events: [] } as unknown as Awaited<ReturnType<GatewayOptions['portfolio']['positions']>>;

type Overrides = Partial<Omit<GatewayOptions, 'ledger'>> & { ledger?: Partial<GatewayLedger> };

function setup(overrides: Overrides = {}) {
  const commits: OrderCommitInput[] = [];
  const logs: string[] = [];
  const created: unknown[] = [];
  const recorded: unknown[] = [];
  const placed: CreateOutcome = { kind: 'placed', orderId: 'order-1', fillCount: 0, remainingCount: 100, tsMs: NOW };
  const marketCalls: string[] = [];
  const feeCalls: string[] = [];
  const calls = { status: 0, netting: 0, privateLive: 0 };
  const state = { now: NOW };
  const ledgerStandIn: GatewayLedger = {
    isReady: () => true,
    commitOrder: (input): Promise<OrderCommitResult> => {
      commits.push(input);
      return Promise.resolve('committed');
    },
    dayCost: () => Promise.resolve(0),
    latestLocalDate: () => Promise.resolve(undefined),
    getOrder: () => Promise.resolve(undefined),
    openOrders: () => Promise.resolve([]),
    ...overrides.ledger,
  };
  const { ledger: _ledger, ...rest } = overrides;
  void _ledger;
  const options: GatewayOptions = {
    environment: 'production',
    productionOrdersOn: () => true,
    synthetic: false,
    orders: {
      create: (r) => {
        created.push(r);
        return Promise.resolve(placed);
      },
      cancel: () => Promise.resolve({ kind: 'unknown' }),
      getOrders: () => Promise.resolve({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
    },
    latch: { isLatched: () => false, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: { orderGroupId: () => 'group-1', onOrderRefused: () => undefined },
    ledger: ledgerStandIn,
    steps: { record: (s) => void recorded.push(s) },
    ordersChecked: () => true,
    privateLive: () => {
      calls.privateLive += 1;
      return true;
    },
    privateSilentMs: () => 0,
    // A live book around 2 cents, so the orders here (1 to 2 cents) are inside the price band.
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 100, bestAsk: 300 }),
    market: (t) => {
      marketCalls.push(t);
      return Promise.resolve(marketOf(t));
    },
    feeOf: (t): Promise<MarketFee | undefined> => {
      feeCalls.push(t);
      return Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER });
    },
    portfolio: { positions: () => Promise.resolve({ markets: [], events: [] }), userDataTimestamp: () => Promise.resolve(NOW) },
    account: () => 0,
    exchangeStatus: () => {
      calls.status += 1;
      return Promise.resolve(ACTIVE);
    },
    netting: () => {
      calls.netting += 1;
      return Promise.resolve(NETTING_OFF);
    },
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (l) => void logs.push(l),
    now: () => state.now,
    localDate: () => TODAY,
    newOrderKey: () => KEY,
    ...rest,
  };
  return { gateway: createGateway(options), commits, logs, created, recorded, marketCalls, feeCalls, calls, state };
}

type Setup = ReturnType<typeof setup>;

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;

/** A refusal: the exact result and line, and nothing committed or sent. */
async function expectRefused(s: Setup, intent: unknown, reason: GatewayRefusal): Promise<void> {
  expect(await s.gateway.place(intent)).toEqual({ kind: 'refused', reason });
  expect(s.logs).toEqual([refusedLine(reason)]);
  expect(s.created).toEqual([]);
  expect(s.recorded).toEqual([]);
  expect(s.commits).toEqual([]);
}

/** An order that went through: placed, committed once, sent once. */
async function expectPlaced(s: Setup, intent: unknown = GOOD): Promise<void> {
  expect(await s.gateway.place(intent)).toMatchObject({ kind: 'placed' });
  expect(s.commits).toHaveLength(1);
  expect(s.created).toHaveLength(1);
}

/** Timers the test fires by hand: the deadline's `setTimer` and `clearTimer`. */
function fakeTimers() {
  const timers: { fn: () => void; ms: number; cleared: boolean; fired: boolean }[] = [];
  return {
    setTimer: (fn: () => void, ms: number): unknown => {
      const t = { fn, ms, cleared: false, fired: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t: unknown): void => {
      (t as { cleared: boolean }).cleared = true;
    },
    /** The timers still waiting (not cleared, not fired). */
    waiting: () => timers.filter((t) => !t.cleared && !t.fired),
    fire: (t: { fn: () => void; fired: boolean }): void => {
      t.fired = true;
      t.fn();
    },
  };
}

/** Lets every promise chain that can run, run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
};

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

describe('check 5, the pauses: Kalshi\'s exchange status is read fresh at each order', () => {
  it('reads the status once for an order, and again for the next one', async () => {
    const s = setup();
    await expectPlaced(s);
    expect(s.calls.status).toBe(1);
    expect(await s.gateway.place({ ...GOOD, price: 200 })).toMatchObject({ kind: 'placed' });
    expect(s.calls.status).toBe(2);
  });

  it('the status read has the 20 s deadline: it is set when the read starts, and cleared when it answers', async () => {
    expect(READ_DEADLINE_MS).toBe(20_000);
    const t = fakeTimers();
    const s = setup({ setTimer: t.setTimer, clearTimer: t.clearTimer, exchangeStatus: () => never<ExchangeStatus>() });
    const p = s.gateway.place(GOOD);
    await settle();
    const waiting = t.waiting();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.ms).toBe(READ_DEADLINE_MS);
    t.fire(waiting[0] as NonNullable<(typeof waiting)[0]>);
    expect(await p).toEqual({ kind: 'refused', reason: 'status-unreadable' });
  });

  it('status-unreadable when the status read does not answer in time, and nothing is committed or sent', async () => {
    const t = fakeTimers();
    const s = setup({ setTimer: t.setTimer, clearTimer: t.clearTimer, exchangeStatus: () => never<ExchangeStatus>() });
    const p = s.gateway.place(GOOD);
    await settle();
    t.fire(t.waiting()[0] as NonNullable<ReturnType<typeof t.waiting>[0]>);
    expect(await p).toEqual({ kind: 'refused', reason: 'status-unreadable' });
    expect(s.logs).toEqual([refusedLine('status-unreadable')]);
    expect(s.created).toEqual([]);
    expect(s.commits).toEqual([]);
    expect(s.marketCalls).toEqual([]);
  });

  it('status-unreadable when the status read rejects', async () => {
    const s = setup({ exchangeStatus: () => Promise.reject(new Error('down')) });
    await expectRefused(s, GOOD, 'status-unreadable');
  });

  it('status-unreadable when the status read throws before it returns a promise', async () => {
    const s = setup({
      exchangeStatus: () => {
        throw new Error('down');
      },
    });
    await expectRefused(s, GOOD, 'status-unreadable');
  });

  const unusable: [string, unknown][] = [
    ['null', null],
    ['undefined', undefined],
    ['a string', 'active'],
    ['a number', 1],
    ['an array', []],
    ['an object without shards', { exchangeActive: true, tradingActive: true }],
    ['shards that is a string', { exchangeActive: true, tradingActive: true, shards: 'none' }],
    ['shards that is an object, not a list', { exchangeActive: true, tradingActive: true, shards: { index: 0 } }],
    ['shards that is null', { exchangeActive: true, tradingActive: true, shards: null }],
  ];
  it.each(unusable)('status-unreadable when the status answers %s', async (_name, answer) => {
    const s = setup({ exchangeStatus: () => Promise.resolve(answer as ExchangeStatus) });
    await expectRefused(s, GOOD, 'status-unreadable');
    expect(s.marketCalls).toEqual([]);
  });

  it('exchange-paused when exchangeActive is false', async () => {
    const s = setup({ exchangeStatus: () => Promise.resolve({ ...ACTIVE, exchangeActive: false }) });
    await expectRefused(s, GOOD, 'exchange-paused');
    expect(s.marketCalls).toEqual([]);
  });

  it('exchange-paused when exchangeActive is false even if trading is active, and when both are false', async () => {
    const a = setup({ exchangeStatus: () => Promise.resolve({ exchangeActive: false, tradingActive: true, shards: [] }) });
    await expectRefused(a, GOOD, 'exchange-paused');
    const b = setup({ exchangeStatus: () => Promise.resolve({ exchangeActive: false, tradingActive: false, shards: [] }) });
    await expectRefused(b, GOOD, 'exchange-paused');
  });

  it('trading-paused when only tradingActive is false', async () => {
    const s = setup({ exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: false, shards: [] }) });
    await expectRefused(s, GOOD, 'trading-paused');
    expect(s.marketCalls).toEqual([]);
  });

  it('an exchange that is not plainly active (not true) is paused', async () => {
    const s = setup({ exchangeStatus: () => Promise.resolve({ exchangeActive: 'yes', tradingActive: true, shards: [] } as unknown as ExchangeStatus) });
    await expectRefused(s, GOOD, 'exchange-paused');
  });

  it('a trading flag that is not plainly true is a trading pause', async () => {
    const s = setup({ exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: undefined, shards: [] } as unknown as ExchangeStatus) });
    await expectRefused(s, GOOD, 'trading-paused');
  });
});

describe('check 5, the pauses: the market\'s own shard, judged after the market is read', () => {
  /** The market is on shard 2 unless said otherwise; an order that is to be placed needs shard 0, the order group's (KaDesk's decision 53). */
  const shardsOf = (shards: ExchangeStatus['shards'], marketIndex = 2): Overrides => ({
    exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards }),
    market: (t) => Promise.resolve(marketOf(t, { exchangeIndex: marketIndex })),
  });

  it('exchange-paused when the market\'s shard has its exchange paused, after the market was read', async () => {
    let read = 0;
    const s = setup({
      ...shardsOf([{ index: 2, exchangeActive: false, tradingActive: true }]),
      market: (t) => {
        read += 1;
        return Promise.resolve(marketOf(t, { exchangeIndex: 2 }));
      },
    });
    await expectRefused(s, GOOD, 'exchange-paused');
    expect(read).toBe(1);
    expect(s.feeCalls).toEqual([]);
  });

  it('trading-paused when the market\'s shard has only its trading paused', async () => {
    const s = setup(shardsOf([{ index: 2, exchangeActive: true, tradingActive: false }]));
    await expectRefused(s, GOOD, 'trading-paused');
    expect(s.feeCalls).toEqual([]);
  });

  // Mutation: `own[0]?.exchangeActive === false` (or `tradingActive === false`) in place of `!== true` refuses only a flag that is plainly false, so
  // a flag that is undefined, null, 'true' or 1 slips through (the other flag is true) and the order is placed instead of refused.
  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['null', null],
    ['the string "true"', 'true'],
    ['the number 1', 1],
  ])('exchange-paused when the shard\'s exchangeActive is %s, not plainly true', async (_name, value) => {
    const s = setup(shardsOf([{ index: 2, exchangeActive: value, tradingActive: true }] as unknown as ExchangeStatus['shards']));
    await expectRefused(s, GOOD, 'exchange-paused');
    expect(s.feeCalls).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['null', null],
    ['the string "true"', 'true'],
    ['the number 1', 1],
  ])('trading-paused when the shard\'s tradingActive is %s, not plainly true', async (_name, value) => {
    const s = setup(shardsOf([{ index: 2, exchangeActive: true, tradingActive: value }] as unknown as ExchangeStatus['shards']));
    await expectRefused(s, GOOD, 'trading-paused');
    expect(s.feeCalls).toEqual([]);
  });

  it('exchange-paused comes before trading-paused when the shard has both paused', async () => {
    const s = setup(shardsOf([{ index: 2, exchangeActive: false, tradingActive: false }]));
    await expectRefused(s, GOOD, 'exchange-paused');
  });

  it('status-unreadable when the status lists shards and not the market\'s: no answer for the market\'s shard, after the market was read', async () => {
    let read = 0;
    const s = setup({
      ...shardsOf([{ index: 0, exchangeActive: false, tradingActive: false }]),
      market: (t) => {
        read += 1;
        return Promise.resolve(marketOf(t, { exchangeIndex: 2 }));
      },
    });
    await expectRefused(s, GOOD, 'status-unreadable');
    expect(read).toBe(1);
    expect(s.feeCalls).toEqual([]);
  });

  it('status-unreadable when the status lists shards and not the market\'s, even if every listed shard is active', async () => {
    const s = setup(shardsOf([{ index: 1, exchangeActive: true, tradingActive: true }]));
    await expectRefused(s, GOOD, 'status-unreadable');
  });

  it('status-unreadable when the market\'s shard is listed twice, even when both entries are active', async () => {
    const s = setup(
      shardsOf([
        { index: 2, exchangeActive: true, tradingActive: true },
        { index: 2, exchangeActive: true, tradingActive: true },
      ]),
    );
    await expectRefused(s, GOOD, 'status-unreadable');
  });

  it('status-unreadable when the market\'s shard is listed twice and one entry is paused (not exchange-paused or trading-paused)', async () => {
    const s = setup(
      shardsOf([
        { index: 2, exchangeActive: false, tradingActive: false },
        { index: 2, exchangeActive: true, tradingActive: true },
      ]),
    );
    await expectRefused(s, GOOD, 'status-unreadable');
  });

  it('status-unreadable when the status lists shards and the market does not say its shard is Kalshi\'s (exchangeIndexGiven not true)', async () => {
    for (const given of [false, undefined]) {
      const s = setup({
        exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [{ index: 0, exchangeActive: true, tradingActive: true }] }),
        market: (t) => Promise.resolve(marketOf(t, { exchangeIndex: 0, exchangeIndexGiven: given })),
      });
      await expectRefused(s, GOOD, 'status-unreadable');
    }
  });

  it('a market without exchangeIndexGiven is not judged by the status when it lists no shards, but the order group\'s pick (Kenning\'s decision 39) refuses it', async () => {
    const s = setup({ market: (t) => Promise.resolve(marketOf(t, { exchangeIndexGiven: false })) });
    await expectRefused(s, GOOD, 'no-order-group');
  });

  it('a status with no shards at all leaves the whole exchange\'s answer', async () => {
    const s = setup(shardsOf([], 0));
    await expectPlaced(s);
  });

  it('a shard listed once, active, with the market saying its shard: the order goes through', async () => {
    const s = setup(shardsOf([{ index: 0, exchangeActive: true, tradingActive: true }], 0));
    await expectPlaced(s);
  });

  it('another shard\'s pause does not refuse the order', async () => {
    const s = setup(
      shardsOf(
        [
          { index: 1, exchangeActive: false, tradingActive: false },
          { index: 0, exchangeActive: true, tradingActive: true },
          { index: 3, exchangeActive: true, tradingActive: false },
        ],
        0,
      ),
    );
    await expectPlaced(s);
  });

  it('a shard that is active on another index than 0 goes through with that index\'s group (Kenning\'s decision 39)', async () => {
    const s = setup(shardsOf([{ index: 2, exchangeActive: true, tradingActive: true }]));
    await expectPlaced(s);
  });

  it('the shard is the market\'s exchangeIndex, not the order of the list', async () => {
    const s = setup({
      exchangeStatus: () =>
        Promise.resolve({
          exchangeActive: true,
          tradingActive: true,
          shards: [
            { index: 5, exchangeActive: true, tradingActive: true },
            { index: 0, exchangeActive: true, tradingActive: false },
          ],
        }),
    });
    await expectRefused(s, GOOD, 'trading-paused');
  });
});

describe('check 6, the netting setting: read fresh at each order', () => {
  it('reads the netting setting once for an order, and again for the next one', async () => {
    const s = setup();
    await expectPlaced(s);
    expect(s.calls.netting).toBe(1);
    expect(await s.gateway.place({ ...GOOD, price: 200 })).toMatchObject({ kind: 'placed' });
    expect(s.calls.netting).toBe(2);
  });

  it('the netting read has the 20 s deadline, set when the read starts: still waiting once the status read has answered', async () => {
    const t = fakeTimers();
    const s = setup({ setTimer: t.setTimer, clearTimer: t.clearTimer, netting: () => never<NettingEntries>() });
    const p = s.gateway.place(GOOD);
    await settle();
    const waiting = t.waiting();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.ms).toBe(READ_DEADLINE_MS);
    t.fire(waiting[0] as NonNullable<(typeof waiting)[0]>);
    await p;
  });

  it('the netting read is started before the status read answers: a status read that never answers still has netting asked, each with its own 20 s deadline', async () => {
    const t = fakeTimers();
    let nettingReads = 0;
    const s = setup({
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      exchangeStatus: () => never<ExchangeStatus>(),
      netting: () => {
        nettingReads += 1;
        return never<NettingEntries>();
      },
    });
    const p = s.gateway.place(GOOD);
    await settle();
    expect(nettingReads).toBe(1);
    const waiting = t.waiting();
    expect(waiting).toHaveLength(2);
    expect(waiting.map((w) => w.ms)).toEqual([READ_DEADLINE_MS, READ_DEADLINE_MS]);
    // The status's deadline is the one that refuses the order.
    t.fire(waiting[1] as NonNullable<(typeof waiting)[0]>);
    expect(await p).toEqual({ kind: 'refused', reason: 'status-unreadable' });
  });

  it('the netting read is started before the status read starts', async () => {
    const order: string[] = [];
    const s = setup({
      netting: () => {
        order.push('netting');
        return Promise.resolve(NETTING_OFF);
      },
      exchangeStatus: () => {
        order.push('status');
        return Promise.resolve(ACTIVE);
      },
    });
    await expectPlaced(s);
    expect(order).toEqual(['netting', 'status']);
  });

  it('a netting read that does not answer in time counts as on: a new event is refused netting-new-event', async () => {
    const t = fakeTimers();
    const s = setup({ setTimer: t.setTimer, clearTimer: t.clearTimer, netting: () => never<NettingEntries>() });
    const p = s.gateway.place(GOOD);
    await settle();
    t.fire(t.waiting()[0] as NonNullable<ReturnType<typeof t.waiting>[0]>);
    expect(await p).toEqual({ kind: 'refused', reason: 'netting-new-event' });
    expect(s.logs).toEqual([refusedLine('netting-new-event')]);
    expect(s.created).toEqual([]);
    expect(s.commits).toEqual([]);
  });

  it('a netting read that rejects counts as on: a new event is refused netting-new-event', async () => {
    const s = setup({ netting: () => Promise.reject(new Error('no read key')) });
    await expectRefused(s, GOOD, 'netting-new-event');
  });

  it('a netting read that throws counts as on', async () => {
    const s = setup({
      netting: () => {
        throw new Error('no read key');
      },
    });
    await expectRefused(s, GOOD, 'netting-new-event');
  });

  it('a netting read that fails does not refuse an order in an event the account holds a position in', async () => {
    const s = setup({ netting: () => Promise.reject(new Error('down')), portfolio: { positions: () => Promise.resolve(HELD), userDataTimestamp: () => Promise.resolve(NOW) } });
    await expectPlaced(s);
  });

  it('an entry with no shard that is enabled is on: a new event is refused netting-new-event', async () => {
    const s = setup({ netting: () => Promise.resolve([{ exchangeIndex: null, enabled: true }]) });
    await expectRefused(s, GOOD, 'netting-new-event');
  });

  it('an enabled entry: an event the account holds a position in is not refused', async () => {
    const s = setup({ netting: () => Promise.resolve([{ exchangeIndex: null, enabled: true }]), portfolio: { positions: () => Promise.resolve(HELD), userDataTimestamp: () => Promise.resolve(NOW) } });
    await expectPlaced(s);
  });

  it('an event the account holds only in its events list is not refused while netting is on', async () => {
    const held = { markets: [], events: [{ eventTicker: 'KXTEST', position: 100 }] } as unknown as typeof HELD;
    const s = setup({ netting: () => Promise.resolve([{ exchangeIndex: null, enabled: true }]), portfolio: { positions: () => Promise.resolve(held), userDataTimestamp: () => Promise.resolve(NOW) } });
    await expectPlaced(s);
  });

  it('an entry with no shard that is disabled is off: a new event is not refused', async () => {
    const s = setup({ netting: () => Promise.resolve([{ exchangeIndex: null, enabled: false }]) });
    await expectPlaced(s);
  });

  it('an entry for the market\'s shard that is enabled is on; disabled is off', async () => {
    const on = setup({ netting: () => Promise.resolve([{ exchangeIndex: 0, enabled: true }]) });
    await expectRefused(on, GOOD, 'netting-new-event');
    const off = setup({ netting: () => Promise.resolve([{ exchangeIndex: 0, enabled: false }]) });
    await expectPlaced(off);
  });

  it('another shard\'s entry is not judged: its enabled entry does not make netting on when the market\'s shard has a disabled one', async () => {
    const s = setup({
      netting: () =>
        Promise.resolve([
          { exchangeIndex: 1, enabled: true },
          { exchangeIndex: 0, enabled: false },
        ]),
    });
    await expectPlaced(s);
  });

  it('only another shard\'s entries (none for the market\'s shard, none without a shard) count as on, even when disabled', async () => {
    const s = setup({ netting: () => Promise.resolve([{ exchangeIndex: 1, enabled: false }]) });
    await expectRefused(s, GOOD, 'netting-new-event');
  });

  it('an empty list counts as on: a new event is refused netting-new-event', async () => {
    const s = setup({ netting: () => Promise.resolve([]) });
    await expectRefused(s, GOOD, 'netting-new-event');
  });

  it('an empty list counts as on, but an event the account holds a position in is not refused', async () => {
    const s = setup({ netting: () => Promise.resolve([]), portfolio: { positions: () => Promise.resolve(HELD), userDataTimestamp: () => Promise.resolve(NOW) } });
    await expectPlaced(s);
  });

  it('any enabled entry for the market\'s shard makes netting on: the shard\'s disabled entry and a no-shard enabled one', async () => {
    const s = setup({
      netting: () =>
        Promise.resolve([
          { exchangeIndex: 0, enabled: false },
          { exchangeIndex: null, enabled: true },
        ]),
    });
    await expectRefused(s, GOOD, 'netting-new-event');
  });

  it('the market\'s shard is its exchangeIndex: an entry for shard 0 is judged for a market on shard 0 and one for shard 2 is not', async () => {
    // Only shard 0 takes a resting order (KaDesk's decision 53), so the market is on shard 0 and the entries tell the two shards apart.
    const on = setup({ netting: () => Promise.resolve([{ exchangeIndex: 0, enabled: true }]) });
    await expectRefused(on, GOOD, 'netting-new-event');
    // Shard 0's own entry is off: an entry for shard 2 that is on is not looked at.
    const other = setup({ netting: () => Promise.resolve([{ exchangeIndex: 2, enabled: true }, { exchangeIndex: 0, enabled: false }]) });
    await expectPlaced(other);
  });

  const notEnabledFalse: [string, unknown][] = [
    ['undefined', undefined],
    ['null', null],
    ['the string "false"', 'false'],
    ['0', 0],
  ];
  it.each(notEnabledFalse)('an entry whose enabled is %s (not plainly false) counts as on: a new event is refused netting-new-event', async (_name, enabled) => {
    const s = setup({ netting: () => Promise.resolve([{ exchangeIndex: null, enabled } as unknown as NettingEntries[number]]) });
    await expectRefused(s, GOOD, 'netting-new-event');
  });

  const notAList: [string, unknown][] = [
    ['undefined', undefined],
    ['null', null],
    ['a string', 'false'],
    ['false', false],
    ['an empty object', {}],
  ];
  it.each(notAList)('an answer of %s (not a list) counts as on: a new event is refused netting-new-event', async (_name, answer) => {
    const s = setup({ netting: () => Promise.resolve(answer as NettingEntries) });
    await expectRefused(s, GOOD, 'netting-new-event');
  });

  it('netting is judged after portfolio-stale: a portfolio far behind Kalshi\'s clock is portfolio-stale, not netting-new-event', async () => {
    const s = setup({ netting: () => Promise.resolve([{ exchangeIndex: null, enabled: true }]), clock: { offsetMs: () => 0, kalshiNow: () => NOW + 60_000 } });
    await expectRefused(s, GOOD, 'portfolio-stale');
  });

  it('netting is judged after positions-behind: a portfolio behind the latest fill is positions-behind, not netting-new-event', async () => {
    const s = setup({ netting: () => Promise.resolve([{ exchangeIndex: null, enabled: true }]), lastFillMs: () => NOW });
    await expectRefused(s, GOOD, 'positions-behind');
  });
});

describe('check 7, the clock: improvedbroccoli\'s offset from Kalshi\'s clock', () => {
  it('the limit is 5 s', () => {
    expect(CLOCK_LIMIT_MS).toBe(5_000);
  });

  it('clock-unknown when the offset is undefined', async () => {
    const s = setup({ clock: { offsetMs: () => undefined, kalshiNow: () => NOW } });
    await expectRefused(s, GOOD, 'clock-unknown');
    expect(s.marketCalls).toEqual([]);
  });

  const unknown: [string, () => number | undefined][] = [
    ['NaN', () => Number.NaN],
    ['Infinity', () => Number.POSITIVE_INFINITY],
    ['-Infinity', () => Number.NEGATIVE_INFINITY],
    [
      'a read that throws',
      () => {
        throw new Error('no clock');
      },
    ],
    ['a value that is not a number', () => '100' as unknown as number],
  ];
  it.each(unknown)('clock-unknown when the offset is %s', async (_name, offsetMs) => {
    const s = setup({ clock: { offsetMs, kalshiNow: () => NOW } });
    await expectRefused(s, GOOD, 'clock-unknown');
  });

  it('clock-off when improvedbroccoli is ahead by 5001 ms', async () => {
    const s = setup({ clock: { offsetMs: () => CLOCK_LIMIT_MS + 1, kalshiNow: () => NOW } });
    await expectRefused(s, GOOD, 'clock-off');
    expect(s.marketCalls).toEqual([]);
  });

  it('clock-off when improvedbroccoli is behind by 5001 ms', async () => {
    const s = setup({ clock: { offsetMs: () => -(CLOCK_LIMIT_MS + 1), kalshiNow: () => NOW } });
    await expectRefused(s, GOOD, 'clock-off');
  });

  it('passes at exactly +5000 ms', async () => {
    const s = setup({ clock: { offsetMs: () => CLOCK_LIMIT_MS, kalshiNow: () => NOW } });
    await expectPlaced(s);
  });

  it('passes at exactly -5000 ms', async () => {
    const s = setup({ clock: { offsetMs: () => -CLOCK_LIMIT_MS, kalshiNow: () => NOW } });
    await expectPlaced(s);
  });

  it('passes at offset 0', async () => {
    const s = setup({ clock: { offsetMs: () => 0, kalshiNow: () => NOW } });
    await expectPlaced(s);
  });

  it('the offset is read at each order: one that has since gone off refuses the next', async () => {
    let offset = 0;
    const s = setup({ clock: { offsetMs: () => offset, kalshiNow: () => NOW } });
    expect(await s.gateway.place(GOOD)).toMatchObject({ kind: 'placed' });
    offset = 9_000;
    expect(await s.gateway.place({ ...GOOD, price: 200 })).toEqual({ kind: 'refused', reason: 'clock-off' });
    expect(s.commits).toHaveLength(1);
    expect(s.created).toHaveLength(1);
  });
});

describe('checks 4 to 9, the order they run in', () => {
  it('the group (no-order-group) comes before the status: the status is not read', async () => {
    const s = setup({ groups: { orderGroupId: () => undefined, hasGroup: () => false, onOrderRefused: () => undefined }, exchangeStatus: () => Promise.reject(new Error('down')) });
    await expectRefused(s, GOOD, 'no-order-group');
    expect(s.calls.status).toBe(0);
    expect(s.calls.netting).toBe(0);
  });

  it('netting\'s read is started alongside the status: a refused status has still had the netting setting asked, once', async () => {
    let statusReads = 0;
    const s = setup({
      exchangeStatus: () => {
        statusReads += 1;
        return Promise.resolve({ ...ACTIVE, tradingActive: false });
      },
    });
    await expectRefused(s, GOOD, 'trading-paused');
    expect(statusReads).toBe(1);
    expect(s.calls.netting).toBe(1);
  });

  it('a refused status does not wait for the netting read: a netting read that never answers leaves the refusal at once', async () => {
    const t = fakeTimers();
    const s = setup({
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
      exchangeStatus: () => Promise.resolve({ ...ACTIVE, tradingActive: false }),
      netting: () => never<NettingEntries>(),
    });
    await expectRefused(s, GOOD, 'trading-paused');
  });

  it('an unreadable status comes before the clock, and netting was asked for once', async () => {
    const s = setup({ exchangeStatus: () => Promise.reject(new Error('down')), clock: { offsetMs: () => undefined, kalshiNow: () => NOW } });
    await expectRefused(s, GOOD, 'status-unreadable');
    expect(s.calls.netting).toBe(1);
  });

  it('the pauses come before the clock: a paused exchange with a clock that is off is exchange-paused', async () => {
    const s = setup({ exchangeStatus: () => Promise.resolve({ ...ACTIVE, exchangeActive: false }), clock: { offsetMs: () => 60_000, kalshiNow: () => NOW } });
    await expectRefused(s, GOOD, 'exchange-paused');
  });

  it('netting\'s read is made before the clock is judged: a clock that is off still reads it, once', async () => {
    const s = setup({ clock: { offsetMs: () => undefined, kalshiNow: () => NOW } });
    await expectRefused(s, GOOD, 'clock-unknown');
    expect(s.calls.netting).toBe(1);
  });

  it('clock-unknown comes before private-feed-down', async () => {
    const s = setup({ privateLive: () => false, clock: { offsetMs: () => undefined, kalshiNow: () => NOW } });
    await expectRefused(s, GOOD, 'clock-unknown');
  });

  it('clock-off comes before private-feed-down', async () => {
    const s = setup({ privateLive: () => false, clock: { offsetMs: () => 6_000, kalshiNow: () => NOW } });
    await expectRefused(s, GOOD, 'clock-off');
  });

  it('with the clock fine, the private feed being down is private-feed-down', async () => {
    const s = setup({ privateLive: () => false });
    await expectRefused(s, GOOD, 'private-feed-down');
    expect(s.marketCalls).toEqual([]);
  });

  it('a market that is not active is market-not-active, before its shard\'s pause is looked at', async () => {
    const s = setup({
      exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [{ index: 2, exchangeActive: false, tradingActive: false }] }),
      market: (t) => Promise.resolve(marketOf(t, { exchangeIndex: 2, status: 'closed' })),
    });
    await expectRefused(s, GOOD, 'market-not-active');
  });

  it('the shard\'s pause comes before off-grid: an off-grid price in a paused shard is exchange-paused', async () => {
    const s = setup({
      exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [{ index: 2, exchangeActive: false, tradingActive: true }] }),
      market: (t) => Promise.resolve(marketOf(t, { exchangeIndex: 2 })),
    });
    await expectRefused(s, { ...GOOD, price: 150 }, 'exchange-paused');
  });

  it('with the shard active, the same off-grid price is off-grid', async () => {
    const s = setup({
      exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [{ index: 0, exchangeActive: true, tradingActive: true }] }),
      market: (t) => Promise.resolve(marketOf(t, { exchangeIndex: 0 })),
    });
    await expectRefused(s, { ...GOOD, price: 150 }, 'off-grid');
  });
});
