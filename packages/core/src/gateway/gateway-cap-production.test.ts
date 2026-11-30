import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import { maxOrderCost, maxOrderFee } from '../ledger/order-cost';
import type { MarketFee } from '../ledger/order-fee';
import type { OrderCommitInput, OrderCommitResult } from '../ledger/types';
import type { GatewayOptions } from './gateway';

/**
 * The daily cap is $10 in every run (KaDesk's decision 54 point 2, step 12b). Check 1 refuses production while production orders are off, so this
 * file allows production by mock. There is no cash ceiling any more (KaDesk's decision 60): the last tests say so.
 */

const MULTIPLIER: ExactDecimal = (() => {
  const m = parseExactDecimal('0.07');
  if (m === null) throw new Error('test setup: the multiplier did not parse');
  return m;
})();

const NOW = 1_800_000_000_000;
const TODAY = '2026-11-18';
const KEY = '11111111-2222-4333-8444-555555555555';

const GOOD = { ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 100, count: 100 } as const;

type Env = 'production';
type GatewayModule = typeof import('./gateway');

/** The gateway module with production allowed by mock (production allowed). */
async function loadGateway(): Promise<GatewayModule> {
  vi.resetModules();
  vi.doMock('./production', () => ({ ordersAllowedIn: (env: unknown) => env === 'production' }));
  return import('./gateway');
}

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock('./production');
  vi.resetModules();
});

function marketOf(ticker: string): Market {
  return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
}

/** A gateway in `environment`, with a ledger whose day's cost is `spent`; `over` replaces any option. */
function setup(mod: GatewayModule, environment: Env, spent: number, over: Partial<GatewayOptions> = {}) {
  const commits: OrderCommitInput[] = [];
  const logs: string[] = [];
  const created: unknown[] = [];
  const placed: CreateOutcome = { kind: 'placed', orderId: 'order-1', fillCount: 0, remainingCount: 100, tsMs: NOW };
  const options: GatewayOptions = {
    environment,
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
    ledger: {
      isReady: () => true,
      commitOrder: (input): Promise<OrderCommitResult> => {
        commits.push(input);
        return Promise.resolve('committed');
      },
      dayCost: () => Promise.resolve(spent),
      latestLocalDate: () => Promise.resolve(undefined),
      getOrder: () => Promise.resolve(undefined),
      openOrders: () => Promise.resolve([]),
    },
    steps: { record: () => undefined },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    // A live, reliable, fresh book whose midpoint (100) fits the intent's price.
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 50, bestAsk: 150 }),
    market: (t) => Promise.resolve(marketOf(t)),
    feeOf: (): Promise<MarketFee | undefined> => Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER }),
    portfolio: { positions: () => Promise.resolve({ markets: [], events: [] }), userDataTimestamp: () => Promise.resolve(NOW + 60_000) },
    exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [] }),
    // The primary account, where improvedbroccoli trades since KaDesk's decision 59.
    account: () => 0,
    netting: () => Promise.resolve([{ exchangeIndex: null, enabled: false }]),
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (l) => void logs.push(l),
    now: () => NOW,
    localDate: () => TODAY,
    newOrderKey: () => KEY,
    ...over,
  };
  return { gateway: mod.createGateway(options), commits, logs, created };
}

describe('the gateway: the daily cap (KaDesk\'s decision 54 point 2)', () => {
  const cost = maxOrderCost('bid', 100, 100);
  const fee = maxOrderFee(MULTIPLIER, 'bid', 100, 100);
  if (fee === undefined) throw new Error('test setup: the fee is undefined');

  it('has production allowed (mocked): a production order with nothing spent is placed, not refused production-off', async () => {
    const mod = await loadGateway();
    const s = setup(mod, 'production', 0);
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.commits).toHaveLength(1);
    expect(s.created).toHaveLength(1);
    expect(s.logs).toEqual(['gateway: an order was placed']);
  });

  it('the cap is $10 (KaDesk\'s decision 54 point 2, step 12b)', async () => {
    const mod = await loadGateway();
    expect(mod.DAILY_CAP).toBe(10_000_000);
  });

  it('production: the day at exactly the cap less the order\'s cost and fee places the order', async () => {
    const mod = await loadGateway();
    const s = setup(mod, 'production', mod.DAILY_CAP - cost - fee);
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.commits).toHaveLength(1);
  });

  it('production: one unit more is refused daily-cap, and nothing is committed or sent', async () => {
    const mod = await loadGateway();
    const s = setup(mod, 'production', mod.DAILY_CAP - cost - fee + 1);
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'daily-cap' });
    expect(s.logs).toEqual(['gateway: an order was refused (daily-cap)']);
    expect(s.commits).toEqual([]);
    expect(s.created).toEqual([]);
  });

  it('production: the cap already spent is refused daily-cap', async () => {
    const mod = await loadGateway();
    const s = setup(mod, 'production', mod.DAILY_CAP);
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'daily-cap' });
    expect(s.commits).toEqual([]);
    expect(s.created).toEqual([]);
  });
});

describe('the gateway: no cash ceiling (KaDesk\'s decision 60, which drops KaDesk\'s decision 43 point 3)', () => {
  it('production, the primary account: an order is placed whatever the account holds (no balance is asked for)', async () => {
    const mod = await loadGateway();
    const s = setup(mod, 'production', 0, {
      // an option the gateway no longer has: were it still read, this account would be refused
      ...({ balance: () => Promise.resolve({ balance: 1_000_000_000, portfolioValue: 0, updatedTs: null }) } as unknown as Partial<GatewayOptions>),
    });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'placed', orderKey: KEY, orderId: 'order-1' });
    expect(s.commits).toHaveLength(1);
    expect(s.created).toHaveLength(1);
    expect(s.logs).toEqual(['gateway: an order was placed']);
  });

  it('production: a balance read that would throw is never made, and the steady clock is looked at only by the alarm (its two looks)', async () => {
    const mod = await loadGateway();
    let calls = 0;
    const s = setup(mod, 'production', 0, {
      alarmNow: () => {
        calls += 1;
        return 1000;
      },
      ...({
        balance: () => {
          throw new Error('the balance must not be read');
        },
      } as unknown as Partial<GatewayOptions>),
    });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    // the alarm's two looks (before the reads, and again right before the commit) and nothing for a balance's age
    expect(calls).toBe(2);
  });

  it('the refusals the ceiling gave are gone: a latched production gateway says latched', async () => {
    const mod = await loadGateway();
    const s = setup(mod, 'production', 0, { latch: { isLatched: () => true, onChange: () => () => undefined } });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'latched' });
    expect(s.commits).toEqual([]);
    expect(s.created).toEqual([]);
  });

  it('a clock that moves a long way during the reads no longer refuses a production order', async () => {
    const mod = await loadGateway();
    const clock = { t: 1000 };
    const s = setup(mod, 'production', 0, {
      alarmNow: () => clock.t,
      market: (t) => {
        clock.t = 1000 + 10 * 60_000;
        return Promise.resolve(marketOf(t));
      },
    });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });
});
