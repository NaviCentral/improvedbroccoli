/**
 * A trading key held for cancels only (the owner's decision, 2026-11-23): `ordersAllowed` false refuses every new order `cancels-only` (a resting
 * order and an immediate close), with nothing committed or sent, right after check 1 and again in the last look; absent: no check; a throw refuses;
 * a cancel never asks it.
 */
import { describe, expect, it } from 'vitest';
import { parseExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from '../ledger/types';
import { createGateway, type GatewayOptions } from './gateway';

const NOW = 1_800_000_000_000;
const MULTIPLIER = parseExactDecimal('0.07')!;
const OPEN_STATES = ['committed', 'unknown', 'accepted', 'cancel-asked'];
const placed = (orderId: string): CreateOutcome => ({ kind: 'placed', orderId, fillCount: 0, remainingCount: 100, tsMs: NOW });
const intent = (): Record<string, unknown> => ({ ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 4900, count: 100 });
const closeIntent = (): Record<string, unknown> => ({ ticker: 'KXTEST-1', side: 'yes', action: 'sell', price: 4900, count: 100, close: true });

function setup(overrides: Partial<GatewayOptions> = {}, onMarket?: () => void) {
  const s = {
    creates: [] as OrderRequest[],
    cancels: [] as string[],
    commits: [] as OrderCommitInput[],
    logs: [] as string[],
    orders: new Map<string, CommittedOrder>(),
    keys: 0,
    queue: [] as CreateOutcome[],
    timers: [] as { fn: () => void; cleared: boolean; fired: boolean }[],
  };
  const options: GatewayOptions = {
    environment: 'production',
    productionOrdersOn: () => true,
    synthetic: false,
    orders: {
      getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      getHistoricalOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      historicalCutoff: async () => ({ kind: 'ok', ordersUpdatedMs: 0 }),
      create: async (request) => {
        s.creates.push(request);
        return s.queue.shift() ?? placed(`ORD${s.creates.length}`);
      },
      cancel: async (orderId) => {
        s.cancels.push(orderId);
        return { kind: 'unknown' };
      },
    },
    latch: { isLatched: () => false, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: { orderGroupId: () => 'GRP1', onOrderRefused: () => undefined, isTripped: () => false },
    ledger: {
      isReady: () => true,
      commitOrder: async (input): Promise<OrderCommitResult> => {
        s.commits.push(input);
        s.orders.set(input.orderKey, { ...input, committedAtMs: input.atMs, state: 'committed', stateAtMs: input.atMs, countedCost: input.maxCost, countedFee: input.maxFee, largestPaid: input.yesPrice, largestCount: input.count });
        return 'committed';
      },
      dayCost: async () => 0,
      latestLocalDate: async () => undefined,
      getOrder: async (key) => s.orders.get(key),
      openOrders: async () => [...s.orders.values()].filter((c) => OPEN_STATES.includes(c.state)),
    },
    steps: {
      record: (steps: readonly OrderStepInput[]) => {
        for (const st of steps) {
          const cur = s.orders.get(st.orderKey);
          if (cur !== undefined) s.orders.set(st.orderKey, { ...cur, state: st.kind as CommittedOrder['state'], stateAtMs: st.atMs });
        }
      },
      holds: () => false,
    },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 4800, bestAsk: 5100 }),
    market: async (ticker) => {
      onMarket?.();
      return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 2, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
    },
    feeOf: async () => ({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER }),
    portfolio: {
      positions: async () => ({ markets: [{ ticker: 'KXTEST-1', position: 100 }], events: [] }) as never,
      userDataTimestamp: async () => NOW + 200_000,
    },
    account: () => 0,
    exchangeStatus: async () => ({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: async () => [{ exchangeIndex: null, enabled: false }],
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (line) => void s.logs.push(line),
    audit: () => undefined,
    now: () => NOW,
    alarmNow: () => 1_000,
    localDate: () => '2026-11-23',
    newOrderKey: () => `key-${(s.keys += 1)}`,
    lookupTimers: {
      setTimer: (fn) => {
        const t = { fn, cleared: false, fired: false };
        s.timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        (t as { cleared: boolean }).cleared = true;
      },
    },
    ...overrides,
  };
  return { s, gateway: createGateway(options) };
}

const REFUSED = { kind: 'refused', reason: 'cancels-only' };
const LINE = 'gateway: an order was refused (cancels-only)';

describe('a trading key for cancels only', () => {
  it('refuses a resting order and an immediate close cancels-only, with nothing committed or sent', async () => {
    const h = setup({ ordersAllowed: () => false });
    expect(await h.gateway.place(intent())).toEqual(REFUSED);
    expect(await h.gateway.place(closeIntent())).toEqual(REFUSED);
    expect(h.s.logs.filter((l) => l === LINE)).toHaveLength(2);
    expect(h.s.creates).toEqual([]);
    expect(h.s.commits).toEqual([]);
  });

  it.each([
    [
      'a throw',
      () => {
        throw new Error('x');
      },
    ],
    ['"true"', () => 'true' as never],
    ['1', () => 1 as never],
    ['undefined', () => undefined as never],
  ])('refuses when ordersAllowed is %s (fail closed)', async (_name, allowed) => {
    const h = setup({ ordersAllowed: allowed });
    expect(await h.gateway.place(intent())).toEqual(REFUSED);
    expect(h.s.creates).toEqual([]);
    expect(h.s.commits).toEqual([]);
  });

  it('is turned off after the checks began: the last look refuses it, with nothing committed', async () => {
    let allowed = true;
    const h = setup({ ordersAllowed: () => allowed }, () => void (allowed = false)); // the market read is one of the reads that take time
    expect(await h.gateway.place(intent())).toEqual(REFUSED);
    expect(h.s.logs).toContain(LINE);
    expect(h.s.creates).toEqual([]);
    expect(h.s.commits).toEqual([]);
  });

  it('sends an order when ordersAllowed is exactly true, and when the option is absent', async () => {
    const given = setup({ ordersAllowed: () => true });
    expect(await given.gateway.place(intent())).toMatchObject({ kind: 'placed' });
    expect(given.s.creates).toHaveLength(1);
    const absent = setup();
    expect(await absent.gateway.place(intent())).toMatchObject({ kind: 'placed' });
    expect(absent.s.commits).toHaveLength(1);
  });

  it('a resend of an order whose outcome was unknown, after the key turned cancels-only, sends nothing', async () => {
    let allowed = true;
    const h = setup({ ordersAllowed: () => allowed });
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(intent())).toMatchObject({ kind: 'unknown', orderKey: 'key-1' });
    expect(h.s.creates).toHaveLength(1);
    allowed = false;
    // the lookup finds nothing on Kalshi and would resend the stored order: its checks refuse it cancels-only
    const waiting = h.s.timers.filter((t) => !t.cleared && !t.fired);
    expect(waiting.length).toBeGreaterThan(0);
    waiting[0]!.fired = true;
    waiting[0]!.fn();
    for (let i = 0; i < 6; i += 1) await new Promise<void>((r) => setImmediate(r));
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.commits).toHaveLength(1);
  });

  it('never asks about a cancel: an order placed while allowed is canceled after the key turned cancels-only', async () => {
    let allowed = true;
    const h = setup({ ordersAllowed: () => allowed });
    const result = await h.gateway.place(intent());
    expect(result).toMatchObject({ kind: 'placed' });
    allowed = false;
    await h.gateway.cancel((result as { orderKey: string }).orderKey);
    expect(h.s.cancels).toEqual(['ORD1']);
  });
});
