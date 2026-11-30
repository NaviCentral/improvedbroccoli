import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import { maxOrderCost, maxOrderFee } from '../ledger/order-cost';
import type { MarketFee } from '../ledger/order-fee';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult } from '../ledger/types';
import type { GatewayOptions } from './gateway';

/**
 * The caps' 24-hour lift (step 13b, KaDesk's decision 59 points 5 to 7): while `capsLifted` answers exactly `true` an order skips the per-order, market,
 * event, open-orders and daily caps; never-flip and every other check stay. Each cap is shown refusing when the caps hold (nothing passed, a
 * throw, the text "true") and placing when they are lifted. The lift is read once an order, with the account, and looked at once more right before the commit (restored meanwhile: `caps-restored`). Production is allowed by mock,
 * as gateway-cap-production.test.ts does: the daily cap is production's $10.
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

type GatewayModule = typeof import('./gateway');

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

/** An order the store holds open, improvedbroccoli's, in the primary account, that Kalshi's lists don't show (in flight), in an event of its own. */
let heldCounter = 0;
function held(): CommittedOrder {
  heldCounter += 1;
  return {
    orderKey: `held-${String(heldCounter)}`,
    source: 'improvedbroccoli',
    subaccount: 0,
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
  /** The signed positions (0.01 contracts) of the event's markets. */
  positions?: [string, number][];
  spent?: number;
  store?: CommittedOrder[];
  over?: Partial<GatewayOptions>;
}

function setup(mod: GatewayModule, opts: Opts = {}) {
  const commits: OrderCommitInput[] = [];
  const logs: string[] = [];
  const created: unknown[] = [];
  const placed: CreateOutcome = { kind: 'placed', orderId: 'order-1', fillCount: 0, remainingCount: 100, tsMs: NOW };
  const options: GatewayOptions = {
    environment: 'production',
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
    productionOrdersOn: () => true,
    groups: { orderGroupId: () => 'group-1', onOrderRefused: () => undefined },
    ledger: {
      isReady: () => true,
      commitOrder: (input): Promise<OrderCommitResult> => {
        commits.push(input);
        return Promise.resolve('committed');
      },
      dayCost: () => Promise.resolve(opts.spent ?? 0),
      latestLocalDate: () => Promise.resolve(undefined),
      getOrder: () => Promise.resolve(undefined),
      openOrders: () => Promise.resolve(opts.store ?? []),
    },
    steps: { record: () => undefined },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 50, bestAsk: 150 }),
    market: (t) => Promise.resolve(marketOf(t)),
    feeOf: (): Promise<MarketFee | undefined> => Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER }),
    portfolio: {
      positions: () => Promise.resolve({ markets: (opts.positions ?? []).map(([ticker, position]) => ({ ticker, position })), events: [] } as never),
      userDataTimestamp: () => Promise.resolve(NOW + 60_000),
    },
    exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [] }),
    account: () => 0,
    netting: () => Promise.resolve([{ exchangeIndex: null, enabled: false }]),
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (l) => void logs.push(l),
    now: () => NOW,
    localDate: () => TODAY,
    newOrderKey: () => KEY,
    ...opts.over,
  };
  return { gateway: mod.createGateway(options), commits, logs, created };
}

const LIFTED = { capsLifted: () => true };

/** The ways the lift can fail to be exactly `true`: each leaves the caps on. */
const NOT_LIFTED: [string, Partial<GatewayOptions>][] = [
  ['absent', {}],
  ['false', { capsLifted: () => false }],
  ['a throw', { capsLifted: () => {
    throw new Error('the lift could not be read');
  } }],
  ['the text "true"', { capsLifted: (() => 'true') as unknown as () => boolean }],
  ['the number 1', { capsLifted: (() => 1) as unknown as () => boolean }],
  ['undefined', { capsLifted: (() => undefined) as unknown as () => boolean }],
  ['an object', { capsLifted: (() => ({})) as unknown as () => boolean }],
];

/** One cap: the intent and the state that run into it. */
interface Case {
  name: string;
  reason: string;
  intent: Record<string, unknown>;
  opts: () => Opts;
}

const CASES: Case[] = [
  { name: 'the per-order cap (3 contracts in one order)', reason: 'per-order-cap', intent: { ...GOOD, count: 300 }, opts: () => ({}) },
  { name: 'the market cap (a position of 3 contracts and 1 more)', reason: 'market-cap', intent: GOOD, opts: () => ({ positions: [['KXTEST-1', 300]] }) },
  {
    name: 'the event cap (3 contracts in other markets of the event and 1 more)',
    reason: 'event-cap',
    intent: GOOD,
    opts: () => ({
      positions: [
        ['KXTEST-2', 200],
        ['KXTEST-3', 100],
      ],
    }),
  },
  { name: 'the open-orders cap (3 orders in flight and 1 more)', reason: 'open-orders-cap', intent: GOOD, opts: () => ({ store: [held(), held(), held()] }) },
  { name: 'the daily cap (the day at its $10)', reason: 'daily-cap', intent: GOOD, opts: () => ({ spent: 10_000_000 }) },
];

describe('the gateway: the caps\' lift (KaDesk\'s decision 59 points 5 to 7)', () => {
  for (const c of CASES) {
    describe(c.name, () => {
      it('holds when the caps hold: refused, nothing committed or sent', async () => {
        const mod = await loadGateway();
        const s = setup(mod, c.opts());
        expect(await s.gateway.place(c.intent)).toEqual({ kind: 'refused', reason: c.reason });
        expect(s.logs).toEqual([`gateway: an order was refused (${c.reason})`]);
        expect(s.commits).toEqual([]);
        expect(s.created).toEqual([]);
      });

      it('does not refuse it while lifted (the per-order cap is then 100 contracts): the order is committed and sent', async () => {
        const mod = await loadGateway();
        const s = setup(mod, { ...c.opts(), over: LIFTED });
        expect((await s.gateway.place(c.intent)).kind).toBe('placed');
        expect(s.commits).toHaveLength(1);
        expect(s.created).toHaveLength(1);
      });

      for (const [name, over] of NOT_LIFTED) {
        it(`holds when the lift is ${name}`, async () => {
          const mod = await loadGateway();
          const s = setup(mod, { ...c.opts(), over });
          expect(await s.gateway.place(c.intent)).toEqual({ kind: 'refused', reason: c.reason });
          expect(s.commits).toEqual([]);
          expect(s.created).toEqual([]);
        });
      }
    });
  }

  it('a lifted order\'s maximum cost and fee are still committed, so the day\'s cost counts them', async () => {
    const mod = await loadGateway();
    const s = setup(mod, { spent: 10_000_000, over: LIFTED });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.commits[0]?.maxCost).toBe(maxOrderCost('bid', 100, 100));
    expect(s.commits[0]?.maxFee).toBe(maxOrderFee(MULTIPLIER, 'bid', 100, 100));
  });

  it('a lifted order of 3 contracts is committed at 3 contracts', async () => {
    const mod = await loadGateway();
    const s = setup(mod, { over: LIFTED });
    expect((await s.gateway.place({ ...GOOD, count: 300 })).kind).toBe('placed');
    expect(s.commits[0]?.count).toBe(300);
    expect(s.commits[0]?.maxCost).toBe(maxOrderCost('bid', 100, 300));
  });

  describe('while lifted one order is at most 100 contracts (KaDesk\'s decision 61)', () => {
    it('LIFTED_PER_ORDER_CAP is 100 contracts and equals the order group lifted limit, so the two cannot drift apart', async () => {
      const mod = await loadGateway();
      const { LIFTED_GROUP_LIMIT } = await import('../order-group/group-keeper');
      expect(mod.LIFTED_PER_ORDER_CAP).toBe(10_000);
      expect(mod.LIFTED_PER_ORDER_CAP).toBe(LIFTED_GROUP_LIMIT);
    });

    it('exactly 100 contracts is committed and sent', async () => {
      const mod = await loadGateway();
      const s = setup(mod, { over: LIFTED });
      expect((await s.gateway.place({ ...GOOD, count: 10_000 })).kind).toBe('placed');
      expect(s.commits[0]?.count).toBe(10_000);
      expect(s.created).toHaveLength(1);
    });

    it('the smallest step over 100 contracts (101 contracts) is refused per-order-cap: nothing committed or sent', async () => {
      const mod = await loadGateway();
      const s = setup(mod, { over: LIFTED });
      expect(await s.gateway.place({ ...GOOD, count: 10_100 })).toEqual({ kind: 'refused', reason: 'per-order-cap' });
      expect(s.logs).toEqual(['gateway: an order was refused (per-order-cap)']);
      expect(s.commits).toEqual([]);
      expect(s.created).toEqual([]);
    });

    it('not lifted, the cap is still 1 contract: 100 contracts is refused and 1 contract is placed', async () => {
      const mod = await loadGateway();
      const big = setup(mod);
      expect(await big.gateway.place({ ...GOOD, count: 10_000 })).toEqual({ kind: 'refused', reason: 'per-order-cap' });
      expect(big.commits).toEqual([]);
      const one = setup(mod);
      expect((await one.gateway.place(GOOD)).kind).toBe('placed');
    });

    it('an immediate close over 100 contracts is not refused per-order-cap, lifted or not', async () => {
      const mod = await loadGateway();
      for (const over of [LIFTED, {}]) {
        const s = setup(mod, {
          positions: [['KXTEST-1', 20_000]],
          over: {
            ...over,
            book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 4900, bestAsk: 5100 }),
            groups: { orderGroupId: () => 'group-1', onOrderRefused: () => undefined, isTripped: () => false },
          },
        });
        const result = await s.gateway.place({ ...GOOD, action: 'sell', price: 4900, count: 15_000, close: true });
        expect(result, JSON.stringify(s.logs)).toMatchObject({ kind: 'placed' });
      }
    });
  });

  describe('never-flip is never lifted', () => {
    it('a sell of 2 contracts against a position of 1: refused never-flip while lifted (not the per-order cap that is lifted)', async () => {
      const mod = await loadGateway();
      const s = setup(mod, { positions: [['KXTEST-1', 100]], over: LIFTED });
      expect(await s.gateway.place({ ...GOOD, action: 'sell', count: 200 })).toEqual({ kind: 'refused', reason: 'never-flip' });
      expect(s.logs).toEqual(['gateway: an order was refused (never-flip)']);
      expect(s.commits).toEqual([]);
      expect(s.created).toEqual([]);
    });

    it('a sell of 1 contract against a position of half a contract: refused never-flip, lifted or not', async () => {
      const mod = await loadGateway();
      for (const over of [LIFTED, {}]) {
        const s = setup(mod, { positions: [['KXTEST-1', 50]], over });
        expect(await s.gateway.place({ ...GOOD, action: 'sell', count: 100 })).toEqual({ kind: 'refused', reason: 'never-flip' });
        expect(s.commits).toEqual([]);
      }
    });

    it('a sell within the position is placed while lifted, and so is a sell that closes a position over the market cap', async () => {
      const mod = await loadGateway();
      const s = setup(mod, { positions: [['KXTEST-1', 500]], over: LIFTED });
      expect((await s.gateway.place({ ...GOOD, action: 'sell', count: 300 })).kind).toBe('placed');
    });

    it('a sell beyond the position with another far-side order resting still counts that order while lifted', async () => {
      const mod = await loadGateway();
      const resting: CommittedOrder = { ...held(), ticker: 'KXTEST-1', eventTicker: 'KXTEST', bookSide: 'ask', count: 100, largestCount: 100 };
      const s = setup(mod, { positions: [['KXTEST-1', 150]], store: [resting], over: LIFTED });
      // 100 resting asks + 100 more is 200 against a position of 150
      expect(await s.gateway.place({ ...GOOD, action: 'sell', count: 100 })).toEqual({ kind: 'refused', reason: 'never-flip' });
    });
  });

  describe('the other checks stay while lifted', () => {
    it('the latch still refuses', async () => {
      const mod = await loadGateway();
      const s = setup(mod, { over: { ...LIFTED, latch: { isLatched: () => true, onChange: () => () => undefined } } });
      expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'latched' });
    });

    it('the trading lock still refuses', async () => {
      const mod = await loadGateway();
      const s = setup(mod, { over: { ...LIFTED, tradingLocked: () => true } });
      expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'locked' });
    });

    it('a take past the slippage limit still refuses slippage, and a resting order that would cross still refuses would-cross', async () => {
      const mod = await loadGateway();
      // the best ask is 51 cents, so a take's limit is 3 ticks through it, 54 cents: 55 cents is past it
      const take = setup(mod, { over: { ...LIFTED, book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 4900, bestAsk: 5100 }) } });
      expect(await take.gateway.place({ ...GOOD, price: 5500, take: true })).toEqual({ kind: 'refused', reason: 'slippage' });
      expect(take.commits).toEqual([]);
      expect(take.created).toEqual([]);
      const rest = setup(mod, { over: LIFTED });
      expect(await rest.gateway.place({ ...GOOD, price: 9000 })).toEqual({ kind: 'refused', reason: 'would-cross' });
      expect(rest.commits).toEqual([]);
      expect(rest.created).toEqual([]);
    });

    it('production still refuses (setting off): a lift does not open production', async () => {
      const mod = await loadGateway(false);
      const s = setup(mod, { over: LIFTED });
      expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'production-off' });
    });
  });

  describe('the lift is read once an order, with the account, and looked at once more right before the commit (only when lifted)', () => {
    it('two reads for a lifted order that is placed, and one fresh read for the next, which is not lifted', async () => {
      const mod = await loadGateway();
      let reads = 0;
      let lifted = true;
      const s = setup(mod, {
        over: {
          capsLifted: () => {
            reads += 1;
            return lifted;
          },
        },
      });
      expect((await s.gateway.place({ ...GOOD, count: 300 })).kind).toBe('placed');
      expect(reads).toBe(2); // the one read for the checks, and the look right before the commit
      lifted = false;
      expect(await s.gateway.place({ ...GOOD, ticker: 'KXTEST-2', count: 300 })).toEqual({ kind: 'refused', reason: 'per-order-cap' });
      expect(reads).toBe(3); // refused by the checks, which stop before the commit's look
    });

    it('an order that is not lifted and is placed is read once: there is nothing to look at again', async () => {
      const mod = await loadGateway();
      let reads = 0;
      const s = setup(mod, {
        over: {
          capsLifted: () => {
            reads += 1;
            return false;
          },
        },
      });
      expect((await s.gateway.place(GOOD)).kind).toBe('placed');
      expect(reads).toBe(1);
    });

    it('the checks use the one read: a lifted order that runs every cap\'s place in the checks is read twice, not more', async () => {
      const mod = await loadGateway();
      let reads = 0;
      const s = setup(mod, {
        spent: 10_000_000,
        positions: [['KXTEST-1', 300]],
        store: [held(), held(), held()],
        over: {
          capsLifted: () => {
            reads += 1;
            return true;
          },
        },
      });
      expect((await s.gateway.place({ ...GOOD, count: 300 })).kind).toBe('placed');
      expect(reads).toBe(2); // the one read for the checks, and the look right before the commit
    });

    it('a lift that is true at the first look and false later is refused caps-restored right before the commit: nothing committed or sent', async () => {
      const mod = await loadGateway();
      let reads = 0;
      const s = setup(mod, {
        over: {
          capsLifted: () => {
            reads += 1;
            return reads === 1;
          },
        },
      });
      expect(await s.gateway.place({ ...GOOD, count: 300 })).toEqual({ kind: 'refused', reason: 'caps-restored' });
      expect(s.logs).toEqual(['gateway: an order was refused (caps-restored)']);
      expect(reads).toBe(2);
      expect(s.commits).toEqual([]);
      expect(s.created).toEqual([]);
    });

    it('an immediate close is not looked at again: a lift that ends during its reads does not refuse it caps-restored, and it goes as it would unlifted', async () => {
      const mod = await loadGateway();
      let reads = 0;
      const s = setup(mod, {
        positions: [['KXTEST-1', 200]],
        over: {
          capsLifted: () => {
            reads += 1;
            return reads === 1;
          },
          book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 4900, bestAsk: 5100 }),
          groups: { orderGroupId: () => 'group-1', onOrderRefused: () => undefined, isTripped: () => false },
        },
      });
      const result = await s.gateway.place({ ...GOOD, action: 'sell', price: 4900, count: 100, close: true });
      expect(result, JSON.stringify(s.logs)).toMatchObject({ kind: 'placed' });
      expect(s.logs).toEqual(['gateway: an immediate close was placed']);
      expect(reads).toBe(1); // the one read for the checks; a close has no look right before the commit
      expect(s.commits).toHaveLength(1);
      expect(s.commits[0]?.immediateClose).toBe(true);
      expect(s.created).toHaveLength(1);
    });

    it('a lift that throws at the look right before the commit counts as restored', async () => {
      const mod = await loadGateway();
      let reads = 0;
      const s = setup(mod, {
        over: {
          capsLifted: () => {
            reads += 1;
            if (reads > 1) throw new Error('the lift could not be read');
            return true;
          },
        },
      });
      expect(await s.gateway.place({ ...GOOD, count: 300 })).toEqual({ kind: 'refused', reason: 'caps-restored' });
      expect(s.commits).toEqual([]);
    });

    it('is not read when the account is refused (no-subaccount), production is refused or the run is simulated', async () => {
      let reads = 0;
      const over: Partial<GatewayOptions> = {
        capsLifted: () => {
          reads += 1;
          return true;
        },
      };
      const mod = await loadGateway();
      const noAccount = setup(mod, { over: { ...over, account: () => undefined } });
      expect(await noAccount.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'no-subaccount' });
      const simulated = setup(mod, { over: { ...over, synthetic: true } });
      expect(await simulated.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'simulated' });
      const shut = await loadGateway(false);
      const locked = setup(shut, { over });
      expect(await locked.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'production-off' });
      expect(reads).toBe(0);
    });
  });
});
