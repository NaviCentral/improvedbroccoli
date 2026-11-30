import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { MarketFee } from '../ledger/order-fee';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult } from '../ledger/types';
import type { GatewayOptions } from './gateway';

/**
 * The trading account (step 12b; KaDesk's decisions 54 point 2, 56 point 2 and 57): `place` reads `account` ONCE, right after the production-orders check (check 1),
 * refuses `no-subaccount` for anything but an integer 0 to 63, and uses that one value for every read, filter, commit and request of the order.
 * There is no cash ceiling (KaDesk's decision 60). Production is allowed by mock here (as gateway-cap-production.test.ts
 * does), or refused, to see that the account is asked after it. A resend's account is in gateway-resend.test.ts.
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
const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;

type GatewayModule = typeof import('./gateway');
type OrdersQuery = Parameters<GatewayOptions['orders']['getOrders']>[0];

/** The gateway module with production allowed by mock (`open`) or refused (production refused). */
async function loadGateway(open = true): Promise<GatewayModule> {
  vi.resetModules();
  vi.doMock('./production', () => ({ ordersAllowedIn: (env: unknown) => open && env === 'production' }));
  return import('./gateway');
}

afterEach(() => {
  vi.doUnmock('./production');
  vi.resetModules();
});

function marketOf(ticker: string): Market {
  return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
}

/** An order the store holds open, improvedbroccoli's, in `subaccount`, that Kalshi's lists don't show (in flight), in an event of its own. */
let heldCounter = 0;
function held(subaccount: number): CommittedOrder {
  heldCounter += 1;
  return {
    orderKey: `held-${String(heldCounter)}`,
    source: 'improvedbroccoli',
    subaccount,
    ticker: `KXOTHER${String(heldCounter)}-1`,
    eventTicker: `KXOTHER${String(heldCounter)}`,
    bookSide: 'bid',
    yesPrice: 100,
    count: 100,
    immediateClose: false,
    maxCost: 10_000,
    maxFee: 1_000,
    localDate: TODAY,
    committedAtMs: NOW - 60_000,
    state: 'accepted',
    stateAtMs: NOW - 60_000,
    countedCost: 10_000,
    countedFee: 1_000,
    largestPaid: 100,
    largestCount: 100,
  };
}

interface Opts {
  /** What `account` answers (it may answer what a number never is, or throw). */
  account?: () => unknown;
  store?: CommittedOrder[];
  spent?: number;
  /** The day's cost by account (the ledger counts the asked account's orders only); an account not listed has a day of `spent`. */
  daysBy?: Record<number, number>;
  over?: Partial<GatewayOptions>;
}

function setup(mod: GatewayModule, opts: Opts = {}) {
  const commits: OrderCommitInput[] = [];
  const logs: string[] = [];
  const created: OrderRequest[] = [];
  const counts = { account: 0, market: 0, status: 0, netting: 0, positions: 0, orders: 0, dayCost: 0, fee: 0, timestamp: 0 };
  const nettingAccounts: number[] = [];
  const dayCostAccounts: number[] = [];
  const positionReads: [string, number][] = [];
  const orderQueries: OrdersQuery[] = [];
  const placed: CreateOutcome = { kind: 'placed', orderId: 'order-1', fillCount: 0, remainingCount: 100, tsMs: NOW };
  const accountOf = opts.account ?? ((): unknown => 0);
  const options: GatewayOptions = {
    environment: 'production',
    synthetic: false,
    orders: {
      create: (r) => {
        created.push(r);
        return Promise.resolve(placed);
      },
      cancel: () => Promise.resolve({ kind: 'unknown' }),
      getOrders: (q) => {
        counts.orders += 1;
        orderQueries.push(q);
        return Promise.resolve({ kind: 'ok', orders: [], cursor: '', skipped: 0 });
      },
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
      dayCost: (_date, subaccount) => {
        counts.dayCost += 1;
        dayCostAccounts.push(subaccount);
        return Promise.resolve(opts.daysBy?.[subaccount] ?? opts.spent ?? 0);
      },
      latestLocalDate: () => Promise.resolve(undefined),
      getOrder: () => Promise.resolve(undefined),
      openOrders: () => Promise.resolve(opts.store ?? []),
    },
    steps: { record: () => undefined },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 50, bestAsk: 150 }),
    market: (t) => {
      counts.market += 1;
      return Promise.resolve(marketOf(t));
    },
    feeOf: (): Promise<MarketFee | undefined> => {
      counts.fee += 1;
      return Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER });
    },
    portfolio: {
      positions: (eventTicker, subaccount) => {
        counts.positions += 1;
        positionReads.push([eventTicker, subaccount]);
        return Promise.resolve({ markets: [], events: [] });
      },
      userDataTimestamp: () => {
        counts.timestamp += 1;
        return Promise.resolve(NOW + 60_000);
      },
    },
    account: () => {
      counts.account += 1;
      return accountOf() as number | undefined;
    },
    exchangeStatus: () => {
      counts.status += 1;
      return Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [] });
    },
    netting: (subaccount) => {
      counts.netting += 1;
      nettingAccounts.push(subaccount);
      return Promise.resolve([{ exchangeIndex: null, enabled: false }]);
    },
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (l) => void logs.push(l),
    now: () => NOW,
    localDate: () => TODAY,
    newOrderKey: () => KEY,
    ...opts.over,
  };
  return { gateway: mod.createGateway(options), commits, logs, created, counts, nettingAccounts, dayCostAccounts, positionReads, orderQueries };
}

describe('the gateway: the trading account (step 12b)', () => {
  it.each([0, 3, 63])('account %i: read once, and it is the account of the positions, the netting, the resting reads, the commit and the request', async (account) => {
    const mod = await loadGateway();
    const s = setup(mod, { account: () => account });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.counts.account).toBe(1);
    expect(s.positionReads).toEqual([['KXTEST', account]]);
    expect(s.nettingAccounts).toEqual([account]);
    // the account's list and the event's list
    expect(s.orderQueries).toHaveLength(2);
    expect(s.orderQueries.map((q) => q.subaccount)).toEqual([account, account]);
    expect(s.commits).toHaveLength(1);
    expect(s.commits[0]?.subaccount).toBe(account);
    expect(s.created).toHaveLength(1);
    expect(s.created[0]?.subaccount).toBe(account);
  });

  it('is read once an order even when the account changes during it: the answers after the first are not asked', async () => {
    const mod = await loadGateway();
    let n = 0;
    const s = setup(mod, { account: () => (n++ === 0 ? 3 : 5) });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(n).toBe(1);
    expect(s.commits[0]?.subaccount).toBe(3);
    expect(s.created[0]?.subaccount).toBe(3);
    expect(s.orderQueries.map((q) => q.subaccount)).toEqual([3, 3]);
  });

  it('is asked at every order', async () => {
    const mod = await loadGateway();
    let n = 0;
    const s = setup(mod, { account: () => (n++ === 0 ? 3 : 4), over: { newOrderKey: (() => { let k = 0; return () => `2222222${String((k += 1))}-2222-4333-8444-555555555555`; })() } });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect((await s.gateway.place({ ...GOOD, ticker: 'KXTEST-2' })).kind).toBe('placed');
    expect(s.commits.map((c) => c.subaccount)).toEqual([3, 4]);
    expect(s.created.map((c) => c.subaccount)).toEqual([3, 4]);
  });

  it.each([
    ['undefined', () => undefined],
    ['a throw', () => { throw new Error('the keys are gone'); }],
    ['64', () => 64],
    ['-1', () => -1],
    ['1.5', () => 1.5],
    ['NaN', () => Number.NaN],
    ['Infinity', () => Number.POSITIVE_INFINITY],
    ['the text "3"', () => '3'],
    ['null', () => null],
    ['an object', () => ({})],
  ])('%s: refused no-subaccount, with nothing read, committed or sent', async (_name, account) => {
    const mod = await loadGateway();
    const s = setup(mod, { account });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'no-subaccount' });
    expect(s.logs).toEqual([refusedLine('no-subaccount')]);
    expect(s.counts).toEqual({ account: 1, market: 0, status: 0, netting: 0, positions: 0, orders: 0, dayCost: 0, fee: 0, timestamp: 0 });
    expect(s.commits).toEqual([]);
    expect(s.created).toEqual([]);
  });

  it('production with no account: refused no-subaccount before anything is read', async () => {
    const mod = await loadGateway();
    const s = setup(mod, { account: () => undefined });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'no-subaccount' });
    expect(s.counts.status).toBe(0);
    expect(s.created).toEqual([]);
  });

  it('is asked after the production-orders check: production-off (and simulated) refuse before the account is asked', async () => {
    const shut = await loadGateway(false);
    const off = setup(shut, { account: () => undefined });
    expect(await off.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'production-off' });
    expect(off.counts.account).toBe(0);
    const open = await loadGateway(true);
    const sim = setup(open, { account: () => undefined, over: { synthetic: true } });
    expect(await sim.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'simulated' });
    expect(sim.counts.account).toBe(0);
  });

  it('a malformed intent is refused before the account is asked', async () => {
    const mod = await loadGateway();
    const s = setup(mod, { account: () => undefined });
    expect(await s.gateway.place({ ticker: 'x' })).toEqual({ kind: 'refused', reason: 'malformed' });
    expect(s.counts.account).toBe(0);
  });
});

describe('the gateway: the store\'s orders in flight are those of the trading account', () => {
  const three = (subaccount: number): CommittedOrder[] => [held(subaccount), held(subaccount), held(subaccount)];

  it.each([
    [0, 0, 'open-orders-cap'],
    [3, 3, 'open-orders-cap'],
    [3, 0, 'placed'],
    [0, 3, 'placed'],
  ] as const)('account %i with 3 open orders of improvedbroccoli\'s in account %i: %s', async (account, storeAccount, expected) => {
    const mod = await loadGateway();
    const s = setup(mod, { account: () => account, store: three(storeAccount) });
    const r = await s.gateway.place(GOOD);
    if (expected === 'placed') {
      expect(r.kind).toBe('placed');
      expect(s.commits).toHaveLength(1);
    } else {
      expect(r).toEqual({ kind: 'refused', reason: expected });
      expect(s.commits).toEqual([]);
    }
  });
});

describe('the gateway: the day\'s cap with the trading account (no cash ceiling: KaDesk\'s decision 60)', () => {
  it.each([0, 1, 3, 63])('production, account %i: the order is placed in that account, whatever the account holds', async (account) => {
    const mod = await loadGateway();
    const s = setup(mod, { account: () => account });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.commits[0]?.subaccount).toBe(account);
    expect(s.created[0]?.subaccount).toBe(account);
  });

  it("the day's cap is $10, at account 3 too", async () => {
    const mod = await loadGateway();
    expect(mod.DAILY_CAP).toBe(10_000_000);
    const prod = setup(mod, { account: () => 3, spent: mod.DAILY_CAP });
    expect(await prod.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'daily-cap' });
  });

  it.each([3, 63])('the day\'s cost is the order\'s own account\'s: account %i is asked, and the primary account\'s $11 day does not count against it', async (account) => {
    const mod = await loadGateway();
    const s = setup(mod, { account: () => account, daysBy: { 0: 11_000_000, [account]: 0 } });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.dayCostAccounts).toEqual([account]);
  });

  it('the cap is judged on the account\'s own day: with the primary account at $10 (at the cap) and account 3 at $0, an order at 3 passes and one at 0 is refused', async () => {
    const mod = await loadGateway();
    const daysBy = { 0: mod.DAILY_CAP, 3: 0 };
    const at3 = setup(mod, { account: () => 3, daysBy });
    expect((await at3.gateway.place(GOOD)).kind).toBe('placed');
    expect(at3.dayCostAccounts).toEqual([3]);
    const at0 = setup(mod, { account: () => 0, daysBy });
    expect(await at0.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'daily-cap' });
    expect(at0.dayCostAccounts).toEqual([0]);
  });
});
