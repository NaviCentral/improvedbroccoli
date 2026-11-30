import { describe, expect, it } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { MarketFee } from '../ledger/order-fee';
import type { OrderCommitInput, OrderCommitResult } from '../ledger/types';
import type { GatewayOptions } from './gateway';

/**
 * Check 1 with the owner's production-orders setting (KaDesk's decision 51 points 3 and 6; Kenning's decision 38): production takes an order only while
 * the setting (`productionOrdersOn`, read fresh at each order, exactly `true`) is on. The real `ordersAllowedIn` runs.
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

function loadGateway(): Promise<GatewayModule> {
  return import('./gateway');
}

function marketOf(ticker: string): Market {
  return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
}

function setup(mod: GatewayModule, environment: Env, over: Partial<GatewayOptions> = {}) {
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
      dayCost: () => Promise.resolve(0),
      latestLocalDate: () => Promise.resolve(undefined),
      getOrder: () => Promise.resolve(undefined),
      openOrders: () => Promise.resolve([]),
    },
    steps: { record: () => undefined },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 50, bestAsk: 150 }),
    market: (t) => Promise.resolve(marketOf(t)),
    feeOf: (): Promise<MarketFee | undefined> => Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER }),
    portfolio: { positions: () => Promise.resolve({ markets: [], events: [] }), userDataTimestamp: () => Promise.resolve(NOW + 60_000) },
    exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [] }),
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
  return { gateway: mod.createGateway(options), options, commits, logs, created };
}

/** The setting as the gateway might be given it: a function, a function that throws, or none. */
const SETTINGS: [string, GatewayOptions['productionOrdersOn'], boolean][] = [
  ['absent', undefined, false],
  ['true', () => true, true],
  ['false', () => false, false],
  ['a throw', () => {
    throw new Error('the setting could not be read');
  }, false],
  ['the text "true"', (() => 'true') as unknown as () => boolean, false],
  ['the number 1', (() => 1) as unknown as () => boolean, false],
  ['null', (() => null) as unknown as () => boolean, false],
  ['undefined', (() => undefined) as unknown as () => boolean, false],
  ['an object', (() => ({})) as unknown as () => boolean, false],
];

describe('the gateway: check 1 with the owner\'s production-orders setting (KaDesk\'s decision 51)', () => {
  for (const [name, setting, opens] of SETTINGS) {
    it(`production, setting ${name}: ${opens ? 'placed' : 'refused production-off'}`, async () => {
      const mod = await loadGateway();
      const s = setup(mod, 'production', { productionOrdersOn: setting });
      const r = await s.gateway.place(GOOD);
      if (opens) {
        expect(r.kind).toBe('placed');
        expect(s.created).toHaveLength(1);
        expect(s.commits).toHaveLength(1);
      } else {
        expect(r).toEqual({ kind: 'refused', reason: 'production-off' });
        expect(s.logs).toEqual(['gateway: an order was refused (production-off)']);
        expect(s.created).toEqual([]);
        expect(s.commits).toEqual([]);
      }
    });
  }

  it('reads the setting fresh at each order: off, then on, then off again', async () => {
    const mod = await loadGateway();
    let on = false;
    const s = setup(mod, 'production', { productionOrdersOn: () => on });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'production-off' });
    on = true;
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    on = false;
    expect(await s.gateway.place({ ...GOOD, price: 200 })).toEqual({ kind: 'refused', reason: 'production-off' });
    expect(s.created).toHaveLength(1);
  });

  it('a setting that throws once, then is true, refuses the first order and places the second', async () => {
    const mod = await loadGateway();
    let calls = 0;
    const s = setup(mod, 'production', {
      productionOrdersOn: () => {
        calls += 1;
        if (calls === 1) throw new Error('the setting could not be read');
        return true;
      },
    });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'production-off' });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });

  it('a setting turned off while the order\'s reads run (after check 1, before the commit) refuses production-off: no commit, nothing sent', async () => {
    const mod = await loadGateway();
    let on = true;
    const base = setup(mod, 'production', { productionOrdersOn: () => on });
    const created: unknown[] = [];
    const commits: unknown[] = [];
    const s = setup(mod, 'production', {
      productionOrdersOn: () => on,
      market: (t) => {
        on = false;
        return Promise.resolve(marketOf(t));
      },
      orders: {
        ...base.options.orders,
        create: (r) => {
          created.push(r);
          return Promise.resolve({ kind: 'unknown' });
        },
      },
      ledger: {
        ...base.options.ledger,
        commitOrder: (input) => {
          commits.push(input);
          return Promise.resolve('committed');
        },
      },
    });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'production-off' });
    expect(commits).toEqual([]);
    expect(created).toEqual([]);
  });

  it('a setting turned off inside the commit withdraws the create at the send: the commit is made, nothing goes to Kalshi', async () => {
    const mod = await loadGateway();
    let on = true;
    const base = setup(mod, 'production', { productionOrdersOn: () => on });
    const sent: unknown[] = [];
    const commits: unknown[] = [];
    const s = setup(mod, 'production', {
      productionOrdersOn: () => on,
      orders: {
        ...base.options.orders,
        // As the real order client does: ask `mayStillSend` right before signing; false is a local refusal, status 0, and no request.
        create: (r, opts) => {
          if (opts?.mayStillSend?.() === false) return Promise.resolve({ kind: 'refused', status: 0, code: 'withdrawn' } as unknown as CreateOutcome);
          sent.push(r);
          return Promise.resolve({ kind: 'placed', orderId: 'order-1', fillCount: 0, remainingCount: 100, tsMs: NOW });
        },
      },
      ledger: {
        ...base.options.ledger,
        commitOrder: (input) => {
          commits.push(input);
          on = false;
          return Promise.resolve('committed');
        },
      },
    });
    expect(await s.gateway.place(GOOD)).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(commits).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it('with the setting still on at the send, the same flow sends (the withdrawal above is the setting\'s, nothing else)', async () => {
    const mod = await loadGateway();
    const base = setup(mod, 'production', { productionOrdersOn: () => true });
    const sent: unknown[] = [];
    const s = setup(mod, 'production', {
      productionOrdersOn: () => true,
      orders: {
        ...base.options.orders,
        create: (r, opts) => {
          if (opts?.mayStillSend?.() === false) return Promise.resolve({ kind: 'refused', status: 0, code: 'withdrawn' } as unknown as CreateOutcome);
          sent.push(r);
          return Promise.resolve({ kind: 'placed', orderId: 'order-1', fillCount: 0, remainingCount: 100, tsMs: NOW });
        },
      },
    });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(sent).toHaveLength(1);
  });

  it('a simulated run is refused as simulated even with the setting on', async () => {
    const mod = await loadGateway();
    const s = setup(mod, 'production', { synthetic: true, productionOrdersOn: () => true });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'simulated' });
    expect(s.created).toEqual([]);
  });

  it('an environment that is not production is refused with the setting on', async () => {
    const mod = await loadGateway();
    const s = setup(mod, 'demo' as unknown as Env, { productionOrdersOn: () => true });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'production-off' });
    expect(s.created).toEqual([]);
  });

  it('with the setting on, production has no cash ceiling (KaDesk\'s decision 60): the order is placed whatever the account holds', async () => {
    const mod = await loadGateway();
    const s = setup(mod, 'production', {
      productionOrdersOn: () => true,
      ...({ balance: () => Promise.resolve({ balance: 31_000_000, portfolioValue: 31_000_000, updatedTs: null }) } as unknown as Partial<GatewayOptions>),
    });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.created).toHaveLength(1);
  });
});
