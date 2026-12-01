import { describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import { maxOrderCost, maxOrderFee } from '../ledger/order-cost';
import type { MarketFee } from '../ledger/order-fee';
import type { OrderCommitInput, OrderCommitResult } from '../ledger/types';
import { createGateway, DAILY_CAP, IDENTICAL_WINDOW_MS, PER_ORDER_CAP, READ_DEADLINE_MS, type GatewayLedger, type GatewayOptions, type GatewayRefusal } from './gateway';

/** The order gateway's checks, up to and including the commit (docs/order-entry.md, "The gateway"). The send, the steps, the cancel and `stop` are in gateway-send.test.ts. */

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

type Overrides = Partial<Omit<GatewayOptions, 'ledger'>> & { ledger?: Partial<GatewayLedger> };

function setup(overrides: Overrides = {}) {
  const commits: OrderCommitInput[] = [];
  const logs: string[] = [];
  const created: unknown[] = [];
  const recorded: unknown[] = [];
  /** The commits and the creates, in the order they happened. */
  const events: string[] = [];
  const placed: CreateOutcome = { kind: 'placed', orderId: 'order-1', fillCount: 0, remainingCount: 100, tsMs: NOW };
  const dayCostCalls: string[] = [];
  const feeCalls: string[] = [];
  const marketCalls: string[] = [];
  const localDateCalls: number[] = [];
  /** `mid` is the default book's midpoint: a test with an order priced far from 100 moves it (the band is 10 cents around it). */
  const state = { now: NOW, stopping: false, groupId: 'group-1' as string | undefined, mid: 100 };
  const ledgerStandIn: GatewayLedger = {
    isReady: () => true,
    commitOrder: (input): Promise<OrderCommitResult> => {
      commits.push(input);
      events.push('commit');
      return Promise.resolve('committed');
    },
    dayCost: (d) => {
      dayCostCalls.push(d);
      return Promise.resolve(0);
    },
    latestLocalDate: () => Promise.resolve(undefined),
    getOrder: () => Promise.resolve(undefined),
    openOrders: () => Promise.resolve([]),
    ...overrides.ledger,
  };
  const { ledger: _ledger, ...rest } = overrides;
  void _ledger;
  const options: GatewayOptions = {
    environment: 'production',
    synthetic: false,
    orders: {
      create: (r) => {
        created.push(r);
        events.push('create');
        return Promise.resolve(placed);
      },
      cancel: () => Promise.resolve({ kind: 'unknown' }),
      getOrders: () => Promise.resolve({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
    },
    stopping: { isStopping: () => state.stopping, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: { orderGroupId: () => state.groupId, hasGroup: () => state.groupId !== undefined && state.groupId !== '', onOrderRefused: () => undefined },
    ledger: ledgerStandIn,
    steps: { record: (s) => void recorded.push(s) },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    // A live, reliable, fresh book whose midpoint (`state.mid`, 100 at first) fits the file's usual intents (price 100).
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: Math.max(1, state.mid - 50), bestAsk: Math.min(9999, state.mid + 50) }),
    market: (t) => {
      marketCalls.push(t);
      return Promise.resolve(marketOf(t));
    },
    feeOf: (t): Promise<MarketFee | undefined> => {
      feeCalls.push(t);
      return Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER });
    },
    portfolio: { positions: () => Promise.resolve({ markets: [], events: [] }), userDataTimestamp: () => Promise.resolve(NOW + 60_000) },
    account: () => 0,
    exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: () => Promise.resolve([{ exchangeIndex: null, enabled: false }]),
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (l) => void logs.push(l),
    now: () => state.now,
    localDate: (ms) => {
      localDateCalls.push(ms);
      return TODAY;
    },
    newOrderKey: () => KEY,
    ...rest,
  };
  return { gateway: createGateway(options), events, commits, logs, created, recorded, dayCostCalls, feeCalls, marketCalls, localDateCalls, state };
}

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;

/** A refusal: the exact result and line, and nothing committed or sent. */
async function expectRefused(s: ReturnType<typeof setup>, intent: unknown, reason: GatewayRefusal): Promise<void> {
  expect(await s.gateway.place(intent)).toEqual({ kind: 'refused', reason });
  expect(s.logs).toEqual([refusedLine(reason)]);
  expect(s.created).toEqual([]);
  expect(s.recorded).toEqual([]);
  if (reason !== 'store-failed') expect(s.commits).toEqual([]);
}

describe('the gateway: the intent (malformed)', () => {
  const bad: [string, unknown][] = [
    ['undefined', undefined],
    ['null', null],
    ['a string', 'KXTEST-1'],
    ['a number', 5],
    ['an array', [GOOD]],
    ['an empty object', {}],
    ['a lower-case ticker', { ...GOOD, ticker: 'kxtest-1' }],
    ['a ticker with a space', { ...GOOD, ticker: 'KX TEST' }],
    ['an empty ticker', { ...GOOD, ticker: '' }],
    ['a ticker of 65 characters', { ...GOOD, ticker: 'A'.repeat(65) }],
    ['a ticker that is a number', { ...GOOD, ticker: 5 }],
    ['no ticker', { side: 'yes', action: 'buy', price: 100, count: 100 }],
    ['a side that is neither', { ...GOOD, side: 'maybe' }],
    ['a side in upper case', { ...GOOD, side: 'YES' }],
    ['an action that is neither', { ...GOOD, action: 'hold' }],
    ['an action in upper case', { ...GOOD, action: 'BUY' }],
    ['price 0', { ...GOOD, price: 0 }],
    ['price 10000', { ...GOOD, price: 10000 }],
    ['price 1.5', { ...GOOD, price: 1.5 }],
    ['a negative price', { ...GOOD, price: -100 }],
    ['a price that is a string', { ...GOOD, price: '100' }],
    ['a price that is NaN', { ...GOOD, price: Number.NaN }],
    ['no price', { ticker: 'KXTEST-1', side: 'yes', action: 'buy', count: 100 }],
    ['count 0', { ...GOOD, count: 0 }],
    ['count 50', { ...GOOD, count: 50 }],
    ['count 150', { ...GOOD, count: 150 }],
    ['count -100', { ...GOOD, count: -100 }],
    ['a count that is a string', { ...GOOD, count: '100' }],
    ['a count that is Infinity', { ...GOOD, count: Number.POSITIVE_INFINITY }],
    ['a count that is NaN', { ...GOOD, count: Number.NaN }],
    ['no count', { ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 100 }],
  ];
  for (const [name, intent] of bad) {
    it(`refuses ${name}`, async () => {
      const s = setup();
      await expectRefused(s, intent, 'malformed');
      expect(s.marketCalls).toEqual([]);
    });
  }

  it('takes the ticker characters the pattern allows', async () => {
    const s = setup();
    const r = await s.gateway.place({ ...GOOD, ticker: 'KX.TEST_1-A' });
    expect(r.kind).toBe('placed');
  });

  it('takes a ticker of 64 characters: it reaches the market read', async () => {
    const ticker = 'A'.repeat(64);
    const s = setup();
    expect((await s.gateway.place({ ...GOOD, ticker })).kind).toBe('placed');
    expect(s.marketCalls).toEqual([ticker]);
  });

  it('takes the lowest and the highest price (1 and 9999), on a market whose bands step by 1', async () => {
    const stepOne = { market: (t: string) => Promise.resolve(marketOf(t, { priceRanges: [{ start: 0, end: 10000, step: 1 }] })) };
    for (const price of [1, 9999]) {
      const s = setup(stepOne);
      s.state.mid = price;
      // 9999 goes as a sell: a bid at the best ask of 9999 would cross the book (step 9e-i, would-cross)
      const r = await s.gateway.place({ ...GOOD, price, action: price === 9999 ? 'sell' : 'buy' });
      expect(r.kind).toBe('placed');
      expect(s.commits[0]?.yesPrice).toBe(price);
    }
  });

  it('refuses a count that is a multiple of 100 but not a safe integer (1e20)', async () => {
    const s = setup();
    await expectRefused(s, { ...GOOD, count: 1e20 }, 'malformed');
    expect(s.marketCalls).toEqual([]);
  });

  it('refuses a malformed intent even when stopped checks would also fail (malformed is first)', async () => {
    const s = setup({ synthetic: true });
    await expectRefused(s, { ...GOOD, price: 0 }, 'malformed');
  });
});

describe('the gateway: the refusals, in the working order', () => {
  it('refuses a simulated run: synthetic true, or anything that is not exactly false', async () => {
    for (const synthetic of [true, undefined, null, 0, '', 'false', 1] as unknown[]) {
      const s = setup({ synthetic: synthetic as boolean });
      await expectRefused(s, GOOD, 'simulated');
      expect(s.marketCalls).toEqual([]);
    }
  });

  it('refuses an environment that is not production as simulated', async () => {
    const s = setup({ environment: 'demo' as unknown as 'production' });
    await expectRefused(s, GOOD, 'simulated');
    expect(s.marketCalls).toEqual([]);
  });

  it('refuses while a press of the kill switch is under way', async () => {
    const s = setup();
    s.state.stopping = true;
    await expectRefused(s, GOOD, 'stopping');
    expect(s.marketCalls).toEqual([]);
  });

  it('refuses with no order group: undefined, and the empty string', async () => {
    for (const groupId of [undefined, '']) {
      const s = setup();
      s.state.groupId = groupId;
      await expectRefused(s, GOOD, 'no-order-group');
      expect(s.marketCalls).toEqual([]);
    }
  });

  it('refuses a group that is not a string', async () => {
    const s = setup({ groups: { orderGroupId: () => 5 as never, onOrderRefused: () => undefined } });
    await expectRefused(s, GOOD, 'no-order-group');
  });

  it('refuses when the private feed is down: false, or anything not exactly true', async () => {
    for (const live of [false, undefined, null, 1, 'true', 0] as unknown[]) {
      const s = setup({ privateLive: () => live as boolean });
      await expectRefused(s, GOOD, 'private-feed-down');
      expect(s.marketCalls).toEqual([]);
    }
  });

  it('refuses when the market read rejects', async () => {
    const s = setup({ market: () => Promise.reject(new Error('down')) });
    await expectRefused(s, GOOD, 'market-unreadable');
  });

  it('refuses when the market read throws at once', async () => {
    const s = setup({
      market: () => {
        throw new Error('sync');
      },
    });
    await expectRefused(s, GOOD, 'market-unreadable');
  });

  it('refuses when the market read answers another ticker', async () => {
    const s = setup({ market: () => Promise.resolve(marketOf('KXOTHER-1')) });
    await expectRefused(s, GOOD, 'market-unreadable');
  });

  it('refuses when the market read answers something that is not an object', async () => {
    for (const answer of [undefined, null, 'KXTEST-1']) {
      const s = setup({ market: () => Promise.resolve(answer as never) });
      await expectRefused(s, GOOD, 'market-unreadable');
    }
  });

  it('refuses a market with no event ticker (undefined, empty, not a string)', async () => {
    for (const eventTicker of [undefined, '', 5]) {
      const s = setup({ market: (t) => Promise.resolve(marketOf(t, { eventTicker })) });
      await expectRefused(s, GOOD, 'market-unreadable');
      expect(s.feeCalls).toEqual([]);
    }
  });

  it('refuses a market that is not active', async () => {
    for (const status of ['closed', 'finalized', 'initialized', 'inactive', 'Active', '', undefined]) {
      const s = setup({ market: (t) => Promise.resolve(marketOf(t, { status })) });
      await expectRefused(s, GOOD, 'market-not-active');
    }
  });

  it('refuses a price off the tick grid', async () => {
    const s = setup({ market: (t) => Promise.resolve(marketOf(t, { priceRanges: [{ start: 0, end: 10000, step: 100 }] })) });
    await expectRefused(s, { ...GOOD, price: 150 }, 'off-grid');
    expect(s.feeCalls).toEqual([]);
  });

  it('refuses a price outside every band', async () => {
    const s = setup({ market: (t) => Promise.resolve(marketOf(t, { priceRanges: [{ start: 1000, end: 9000, step: 100 }] })) });
    await expectRefused(s, { ...GOOD, price: 100 }, 'off-grid');
  });

  it('refuses when the bands are empty or missing (unknown bands refuse)', async () => {
    for (const priceRanges of [[], null]) {
      const s = setup({ market: (t) => Promise.resolve(marketOf(t, { priceRanges })) });
      await expectRefused(s, GOOD, 'off-grid');
    }
  });

  it('judges a NO order by the price the owner typed, on the grid of that price', async () => {
    const s = setup({ market: (t) => Promise.resolve(marketOf(t, { priceRanges: [{ start: 0, end: 10000, step: 500 }] })) });
    // 100 is off a 500 step; a NO buy at 3000 is on it (its yes price 7000 is too).
    await expectRefused(s, { ...GOOD, side: 'no', price: 100 }, 'off-grid');
    const s2 = setup({ market: (t) => Promise.resolve(marketOf(t, { priceRanges: [{ start: 0, end: 10000, step: 500 }] })) });
    s2.state.mid = 7000;
    expect((await s2.gateway.place({ ...GOOD, side: 'no', price: 3000 })).kind).toBe('placed');
  });

  it('refuses an order over the per-order cap (2 contracts)', async () => {
    expect(PER_ORDER_CAP).toBe(100);
    const s = setup();
    await expectRefused(s, { ...GOOD, count: 200 }, 'per-order-cap');
    expect(s.feeCalls).toEqual([]);
    expect(s.dayCostCalls).toEqual([]);
  });

  it('refuses when the day\'s orders are not checked: ordersChecked false, or not exactly true', async () => {
    for (const checked of [false, undefined, 1, 'true'] as unknown[]) {
      const s = setup({ ordersChecked: () => checked as boolean });
      await expectRefused(s, GOOD, 'orders-not-checked');
      expect(s.feeCalls).toEqual([]);
    }
  });

  it('refuses when the ledger is not ready: false, or not exactly true', async () => {
    for (const ready of [false, undefined, 1] as unknown[]) {
      const s = setup({ ledger: { isReady: () => ready as boolean } });
      await expectRefused(s, GOOD, 'orders-not-checked');
      expect(s.dayCostCalls).toEqual([]);
    }
  });

  it('refuses an order that cannot be priced: the fee read rejects, answers undefined, or has no multiplier', async () => {
    const cases: [string, GatewayOptions['feeOf']][] = [
      ['rejects', () => Promise.reject(new Error('down'))],
      [
        'throws at once',
        () => {
          throw new Error('sync');
        },
      ],
      ['answers undefined', () => Promise.resolve(undefined)],
      ['has no multiplier', () => Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => undefined })],
    ];
    for (const [, feeOf] of cases) {
      const s = setup({ feeOf });
      await expectRefused(s, GOOD, 'unpriced');
      expect(s.dayCostCalls).toEqual([]);
    }
  });

  it('refuses an order whose fee is beyond a safe integer (a huge multiplier)', async () => {
    const huge = parseExactDecimal('1000000000000000000000');
    if (huge === null) throw new Error('test setup');
    const s = setup({ feeOf: () => Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => huge }) });
    await expectRefused(s, GOOD, 'unpriced');
  });

  it('asks the fee for the order\'s ticker, from the order\'s moment', async () => {
    const seen: number[] = [];
    const s = setup({
      feeOf: (t) => {
        void t;
        return Promise.resolve({
          eventTicker: 'KXTEST',
          largestSince: (ms) => {
            seen.push(ms);
            return MULTIPLIER;
          },
        });
      },
    });
    await s.gateway.place(GOOD);
    expect(seen).toEqual([NOW]);
  });

  it('refuses when the latest date cannot be read', async () => {
    const s = setup({ ledger: { latestLocalDate: () => Promise.reject(new Error('db')) } });
    await expectRefused(s, GOOD, 'store-failed');
    expect(s.dayCostCalls).toEqual([]);
  });

  it('refuses when the day\'s cost cannot be read', async () => {
    const s = setup({ ledger: { dayCost: () => Promise.reject(new Error('db')) } });
    await expectRefused(s, GOOD, 'store-failed');
  });

  it('refuses when the local date function throws', async () => {
    const s = setup({
      localDate: () => {
        throw new Error('clock');
      },
    });
    await expectRefused(s, GOOD, 'store-failed');
  });

  it('refuses a day\'s cost that is not a non-negative safe integer', async () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '5', undefined, null]) {
      const s = setup({ ledger: { dayCost: () => Promise.resolve(bad as never) } });
      await expectRefused(s, GOOD, 'store-failed');
    }
  });

  it('refuses when the commit rejects (the store failed): nothing is sent', async () => {
    const calls: OrderCommitInput[] = [];
    const s = setup({
      ledger: {
        commitOrder: (i) => {
          calls.push(i);
          return Promise.reject(new Error('db'));
        },
      },
    });
    await expectRefused(s, GOOD, 'store-failed');
    expect(calls).toHaveLength(1);
  });

  it('refuses when the commit answers repeat, or anything but committed', async () => {
    for (const answer of ['repeat', undefined, 'COMMITTED', true]) {
      const calls: OrderCommitInput[] = [];
      const s = setup({
        ledger: {
          commitOrder: (i) => {
            calls.push(i);
            return Promise.resolve(answer as never);
          },
        },
      });
      await expectRefused(s, GOOD, 'store-failed');
      expect(calls).toHaveLength(1);
    }
  });

  it('does not count a refused commit as a recent order', async () => {
    let answer: OrderCommitResult = 'repeat';
    const calls: OrderCommitInput[] = [];
    // A new key each time, as the real one is: a key whose commit was refused is abandoned and never sent.
    let n = 0;
    const s = setup({
      newOrderKey: () => `aaaaaaaa-0000-4000-8000-00000000000${++n}`,
      ledger: {
        commitOrder: (i) => {
          calls.push(i);
          return Promise.resolve(answer);
        },
      },
    });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'store-failed' });
    answer = 'committed';
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(calls).toHaveLength(2);
  });
});

describe('the gateway: an earlier failing check wins over a later one', () => {
  const allFailing = (): Overrides => ({
    synthetic: true,
    environment: 'demo' as unknown as 'production',
    privateLive: () => false,
    ordersChecked: () => false,
    market: () => Promise.reject(new Error('down')),
    feeOf: () => Promise.resolve(undefined),
    ledger: { isReady: () => false, dayCost: () => Promise.reject(new Error('db')) },
  });

  it('simulated beats stopping and everything after', async () => {
    const s = setup(allFailing());
    s.state.stopping = true;
    s.state.groupId = undefined;
    await expectRefused(s, GOOD, 'simulated');
  });

  it('an environment that is not production is simulated too, and beats stopping and everything after', async () => {
    const s = setup({ ...allFailing(), synthetic: false });
    s.state.stopping = true;
    s.state.groupId = undefined;
    await expectRefused(s, GOOD, 'simulated');
  });

  it('stopping beats no-order-group and everything after', async () => {
    const s = setup({ ...allFailing(), synthetic: false, environment: 'production' });
    s.state.stopping = true;
    s.state.groupId = undefined;
    await expectRefused(s, GOOD, 'stopping');
  });

  it('no-order-group beats private-feed-down and everything after', async () => {
    const s = setup({ ...allFailing(), synthetic: false, environment: 'production' });
    s.state.groupId = undefined;
    await expectRefused(s, GOOD, 'no-order-group');
  });

  it('private-feed-down beats market-unreadable and everything after', async () => {
    const s = setup({ ...allFailing(), synthetic: false, environment: 'production' });
    await expectRefused(s, GOOD, 'private-feed-down');
  });

  it('market-unreadable beats everything after', async () => {
    const s = setup({ ...allFailing(), synthetic: false, environment: 'production', privateLive: () => true });
    await expectRefused(s, GOOD, 'market-unreadable');
  });

  it('market-not-active beats off-grid and the caps', async () => {
    const s = setup({ market: (t) => Promise.resolve(marketOf(t, { status: 'closed', priceRanges: [] })), ordersChecked: () => false });
    await expectRefused(s, { ...GOOD, count: 200, price: 150 }, 'market-not-active');
  });

  it('off-grid beats a missing event ticker and the caps', async () => {
    const s = setup({ market: (t) => Promise.resolve(marketOf(t, { eventTicker: undefined })), ordersChecked: () => false });
    await expectRefused(s, { ...GOOD, count: 200, price: 150 }, 'off-grid');
  });

  it('a missing event ticker beats the per-order cap', async () => {
    const s = setup({ market: (t) => Promise.resolve(marketOf(t, { eventTicker: '' })) });
    await expectRefused(s, { ...GOOD, count: 200 }, 'market-unreadable');
  });

  it('per-order-cap beats orders-not-checked', async () => {
    const s = setup({ ordersChecked: () => false, ledger: { isReady: () => false } });
    await expectRefused(s, { ...GOOD, count: 200 }, 'per-order-cap');
  });

  it('orders-not-checked beats unpriced', async () => {
    const s = setup({ ordersChecked: () => false, feeOf: () => Promise.resolve(undefined) });
    await expectRefused(s, GOOD, 'orders-not-checked');
  });

  it('unpriced beats store-failed', async () => {
    const s = setup({ feeOf: () => Promise.resolve(undefined), ledger: { dayCost: () => Promise.reject(new Error('db')) } });
    await expectRefused(s, GOOD, 'unpriced');
  });

  it('store-failed on the day\'s cost beats the daily cap', async () => {
    const s = setup({ ledger: { dayCost: () => Promise.resolve(Number.MAX_SAFE_INTEGER + 1) } });
    await expectRefused(s, GOOD, 'store-failed');
  });

  it('the daily cap beats the identical-order rule', async () => {
    let spent = 0;
    const s = setup({ ledger: { dayCost: () => Promise.resolve(spent) } });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    spent = DAILY_CAP;
    s.logs.length = 0;
    s.state.now = NOW + 1000;
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'daily-cap' });
    expect(s.logs).toEqual([refusedLine('daily-cap')]);
    expect(s.commits).toHaveLength(1);
  });
});

describe('the gateway: the daily cap', () => {
  const cost = maxOrderCost('bid', 100, 100);
  const fee = maxOrderFee(MULTIPLIER, 'bid', 100, 100);
  if (fee === undefined) throw new Error('test setup: the fee is undefined');
  const room = DAILY_CAP - cost - fee;

  it('is $10 with fees (KaDesk\'s decisions 5 and 54 point 2), and the order\'s cost and fee are positive', () => {
    expect(DAILY_CAP).toBe(10_000_000);
    expect(cost).toBe(10_000);
    expect(fee).toBeGreaterThan(0);
  });

  it('lets an order through when the day\'s cost plus the order\'s maximum cost and fee is exactly the cap', async () => {
    const s = setup({ ledger: { dayCost: () => Promise.resolve(room) } });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.commits).toHaveLength(1);
  });

  it('refuses an order one unit over the cap', async () => {
    const s = setup({ ledger: { dayCost: () => Promise.resolve(room + 1) } });
    await expectRefused(s, GOOD, 'daily-cap');
  });

  it('refuses an order when the day is already at the cap, and when it is far over', async () => {
    for (const spent of [DAILY_CAP, DAILY_CAP * 2]) {
      const s = setup({ ledger: { dayCost: () => Promise.resolve(spent) } });
      await expectRefused(s, GOOD, 'daily-cap');
    }
  });

  it('counts the fee: without it the same day would have passed', async () => {
    // room + fee leaves the cost alone fitting exactly, so the fee is what tips it over.
    const s = setup({ ledger: { dayCost: () => Promise.resolve(DAILY_CAP - cost) } });
    await expectRefused(s, GOOD, 'daily-cap');
  });

  it('counts the cost of a NO buy as $1 less its yes price', async () => {
    const noCost = maxOrderCost('ask', 7000, 100);
    expect(noCost).toBe(300_000);
    const noFee = maxOrderFee(MULTIPLIER, 'ask', 7000, 100);
    if (noFee === undefined) throw new Error('test setup');
    const intent = { ...GOOD, side: 'no', price: 3000 };
    const ok = setup({ ledger: { dayCost: () => Promise.resolve(DAILY_CAP - noCost - noFee) } });
    ok.state.mid = 7000;
    expect((await ok.gateway.place(intent)).kind).toBe('placed');
    const over = setup({ ledger: { dayCost: () => Promise.resolve(DAILY_CAP - noCost - noFee + 1) } });
    await expectRefused(over, intent, 'daily-cap');
  });

  it('reads the day\'s cost for the PC\'s local date', async () => {
    const s = setup();
    await s.gateway.place(GOOD);
    expect(s.localDateCalls).toEqual([NOW]);
    expect(s.dayCostCalls).toEqual([TODAY]);
    expect(s.commits[0]?.localDate).toBe(TODAY);
  });

  it('reads and commits against the latest date any order was counted against when that is later (a clock set back)', async () => {
    const s = setup({ ledger: { latestLocalDate: () => Promise.resolve('2026-11-19') } });
    await s.gateway.place(GOOD);
    expect(s.dayCostCalls).toEqual(['2026-11-19']);
    expect(s.commits[0]?.localDate).toBe('2026-11-19');
  });

  it('keeps the PC\'s date when the latest date is earlier or the same', async () => {
    for (const latest of ['2026-11-17', TODAY]) {
      const s = setup({ ledger: { latestLocalDate: () => Promise.resolve(latest) } });
      await s.gateway.place(GOOD);
      expect(s.dayCostCalls).toEqual([TODAY]);
      expect(s.commits[0]?.localDate).toBe(TODAY);
    }
  });

  it('counts the day against the date, not another: a full day refuses only on its own date', async () => {
    const s = setup({
      ledger: { dayCost: (d) => Promise.resolve(d === TODAY ? DAILY_CAP : 0) },
    });
    await expectRefused(s, GOOD, 'daily-cap');
    const s2 = setup({
      ledger: { latestLocalDate: () => Promise.resolve('2026-11-19'), dayCost: (d) => Promise.resolve(d === TODAY ? DAILY_CAP : 0) },
    });
    expect((await s2.gateway.place(GOOD)).kind).toBe('placed');
  });
});

describe('the gateway: the identical-order rule', () => {
  it('refuses the same order within 5 s', async () => {
    const s = setup();
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    s.logs.length = 0;
    s.state.now = NOW + IDENTICAL_WINDOW_MS - 1;
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'identical' });
    expect(s.logs).toEqual([refusedLine('identical')]);
    expect(s.commits).toHaveLength(1);
    expect(s.created).toHaveLength(1);
  });

  it('refuses the same order at once (the same instant)', async () => {
    const s = setup();
    await s.gateway.place(GOOD);
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'identical' });
    expect(s.commits).toHaveLength(1);
  });

  it('allows the same order at exactly 5 s', async () => {
    expect(IDENTICAL_WINDOW_MS).toBe(5000);
    const s = setup();
    await s.gateway.place(GOOD);
    s.state.now = NOW + IDENTICAL_WINDOW_MS;
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.commits).toHaveLength(2);
  });

  it('allows the same order after more than 5 s', async () => {
    const s = setup();
    await s.gateway.place(GOOD);
    s.state.now = NOW + 60_000;
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });

  it('allows an order that differs in price, side or ticker', async () => {
    const s = setup();
    await s.gateway.place(GOOD);
    s.state.now = NOW + 1000;
    s.state.mid = 200; // the book moves up, so a bid at 200 doesn't cross it (step 9e-i, would-cross)
    expect((await s.gateway.place({ ...GOOD, price: 200 })).kind).toBe('placed');
    s.state.mid = 9900; // a NO buy at 100 is YES at 9900
    expect((await s.gateway.place({ ...GOOD, side: 'no' })).kind).toBe('placed');
    s.state.mid = 100;
    expect((await s.gateway.place({ ...GOOD, ticker: 'KXTEST-2' })).kind).toBe('placed');
    expect((await s.gateway.place({ ...GOOD, action: 'sell' })).kind).toBe('placed');
    expect(s.commits).toHaveLength(5);
  });

  it('refuses a different count by the per-order cap, which comes first (1 contract is the only count the cap lets through)', async () => {
    const s = setup();
    await s.gateway.place(GOOD);
    s.state.now = NOW + 1000;
    expect(await s.gateway.place({ ...GOOD, count: 200 })).toEqual({ kind: 'refused', reason: 'per-order-cap' });
  });

  it('counts a NO buy at q after a YES sell at 1 - q as identical (the same ask on the wire)', async () => {
    const s = setup();
    s.state.mid = 7000;
    expect((await s.gateway.place({ ...GOOD, side: 'yes', action: 'sell', price: 7000 })).kind).toBe('placed');
    s.logs.length = 0;
    s.state.now = NOW + 1000;
    expect(await s.gateway.place({ ...GOOD, side: 'no', action: 'buy', price: 3000 })).toEqual({ kind: 'refused', reason: 'identical' });
    expect(s.logs).toEqual([refusedLine('identical')]);
    expect(s.commits).toHaveLength(1);
  });

  it('counts a YES buy at q after a NO sell at 1 - q as identical (both bids)', async () => {
    const s = setup();
    expect((await s.gateway.place({ ...GOOD, side: 'no', action: 'sell', price: 9900 })).kind).toBe('placed');
    s.state.now = NOW + 1000;
    expect(await s.gateway.place({ ...GOOD, side: 'yes', action: 'buy', price: 100 })).toEqual({ kind: 'refused', reason: 'identical' });
  });

  it('does not count a YES buy and a YES sell at one price as identical (a bid and an ask)', async () => {
    const s = setup();
    s.state.mid = 5000;
    await s.gateway.place({ ...GOOD, side: 'yes', action: 'buy', price: 5000 });
    s.state.now = NOW + 1000;
    expect((await s.gateway.place({ ...GOOD, side: 'yes', action: 'sell', price: 5000 })).kind).toBe('placed');
  });

  it('does not count a refused order as recent', async () => {
    const s = setup();
    s.state.stopping = true;
    expect((await s.gateway.place(GOOD)).kind).toBe('refused');
    s.state.stopping = false;
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });

  it('forgets an order once its window has passed, even after other orders came in between', async () => {
    const s = setup();
    s.state.mid = 200; // a book of 150 to 250: neither bid (100, 200) crosses it (step 9e-i, would-cross)
    await s.gateway.place(GOOD);
    s.state.now = NOW + 3000;
    await s.gateway.place({ ...GOOD, price: 200 });
    s.state.now = NOW + 5000;
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    // the second order (committed at +3 s) is still inside its window
    expect(await s.gateway.place({ ...GOOD, price: 200 })).toEqual({ kind: 'refused', reason: 'identical' });
  });

  it('refuses two identical orders sent at once: the second waits its turn and finds the first committed', async () => {
    const s = setup();
    const [a, b] = await Promise.all([s.gateway.place(GOOD), s.gateway.place(GOOD)]);
    expect(a.kind).toBe('placed');
    expect(b).toEqual({ kind: 'refused', reason: 'identical' });
    expect(s.commits).toHaveLength(1);
  });
});

describe('the gateway: the stopping state and the group, checked again before the commit', () => {
  /** A gateway whose reads start a press of the kill switch or change the group, as one would between the first checks and the commit. */
  function changing(during: (state: ReturnType<typeof setup>['state']) => void, where: 'market' | 'feeOf' | 'dayCost') {
    // eslint-disable-next-line prefer-const
    let s: ReturnType<typeof setup>;
    const overrides: Overrides = {};
    if (where === 'market') {
      overrides.market = (t) => {
        during(s.state);
        return Promise.resolve(marketOf(t));
      };
    } else if (where === 'feeOf') {
      overrides.feeOf = () => {
        during(s.state);
        return Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER });
      };
    } else {
      overrides.ledger = {
        dayCost: () => {
          during(s.state);
          return Promise.resolve(0);
        },
      };
    }
    s = setup(overrides);
    return s;
  }

  for (const where of ['market', 'feeOf', 'dayCost'] as const) {
    it(`refuses (stopping) when a press of the kill switch starts during the ${where} read`, async () => {
      const s = changing((st) => {
        st.stopping = true;
      }, where);
      await expectRefused(s, GOOD, 'stopping');
    });

    if (where === 'market') {
      // the group is picked after the market read (Kenning's decision 39), so a replacement during it is simply the group the order carries
      it('carries the new group when the group is replaced during the market read', async () => {
        const s = changing((st) => {
          st.groupId = 'group-2';
        }, where);
        expect((await s.gateway.place(GOOD)).kind).toBe('placed');
        expect((s.created[0] as { orderGroupId?: string } | undefined)?.orderGroupId).toBe('group-2');
      });
    } else {
      it(`refuses (no-order-group) when the group is replaced during the ${where} read`, async () => {
        const s = changing((st) => {
          st.groupId = 'group-2';
        }, where);
        await expectRefused(s, GOOD, 'no-order-group');
      });
    }

    it(`refuses (no-order-group) when the group is lost during the ${where} read`, async () => {
      const s = changing((st) => {
        st.groupId = undefined;
      }, where);
      await expectRefused(s, GOOD, 'no-order-group');
    });
  }

  it('checks the stopping state before the group when both changed', async () => {
    const s = changing((st) => {
      st.stopping = true;
      st.groupId = undefined;
    }, 'feeOf');
    await expectRefused(s, GOOD, 'stopping');
  });

  it('is not fooled by a press of the kill switch that starts and ends again: only the state at the check counts', async () => {
    const s = changing((st) => {
      st.stopping = true;
      st.stopping = false;
    }, 'market');
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });

  it('does not count an order refused at the second check as recent', async () => {
    let pressing = true;
    const s = changing((st) => {
      if (pressing) st.stopping = true;
    }, 'market');
    expect((await s.gateway.place(GOOD)).kind).toBe('refused');
    pressing = false;
    s.state.stopping = false;
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });
});

describe('the gateway: the commit\'s input', () => {
  it('commits the order in full before sending it', async () => {
    const s = setup();
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'placed', orderKey: KEY, orderId: 'order-1' });
    expect(s.events).toEqual(['commit', 'create']);
    expect(s.commits).toEqual([
      {
        orderKey: KEY,
        source: 'improvedbroccoli',
        subaccount: 0,
        ticker: 'KXTEST-1',
        eventTicker: 'KXTEST',
        bookSide: 'bid',
        yesPrice: 100,
        count: 100,
        immediateClose: false,
        maxCost: maxOrderCost('bid', 100, 100),
        maxFee: maxOrderFee(MULTIPLIER, 'bid', 100, 100),
        localDate: TODAY,
        atMs: NOW,
      },
    ]);
  });

  it('commits a NO buy at 3000 as an ask at 7000, its cost the NO price', async () => {
    const s = setup();
    s.state.mid = 7000;
    await s.gateway.place({ ...GOOD, side: 'no', action: 'buy', price: 3000 });
    expect(s.commits).toHaveLength(1);
    const c = s.commits[0];
    expect(c?.bookSide).toBe('ask');
    expect(c?.yesPrice).toBe(7000);
    expect(c?.count).toBe(100);
    expect(c?.maxCost).toBe(maxOrderCost('ask', 7000, 100));
    expect(c?.maxCost).toBe(300_000);
    expect(c?.maxFee).toBe(maxOrderFee(MULTIPLIER, 'ask', 7000, 100));
  });

  it('commits a NO sell at 3000 as a bid at 7000', async () => {
    const s = setup();
    s.state.mid = 7000;
    await s.gateway.place({ ...GOOD, side: 'no', action: 'sell', price: 3000 });
    expect(s.commits[0]?.bookSide).toBe('bid');
    expect(s.commits[0]?.yesPrice).toBe(7000);
    expect(s.commits[0]?.maxCost).toBe(maxOrderCost('bid', 7000, 100));
  });

  it('commits a YES sell at 6000 as an ask at 6000', async () => {
    const s = setup();
    s.state.mid = 6000;
    await s.gateway.place({ ...GOOD, side: 'yes', action: 'sell', price: 6000 });
    expect(s.commits[0]?.bookSide).toBe('ask');
    expect(s.commits[0]?.yesPrice).toBe(6000);
    expect(s.commits[0]?.maxCost).toBe(maxOrderCost('ask', 6000, 100));
    expect(s.commits[0]?.maxFee).toBe(maxOrderFee(MULTIPLIER, 'ask', 6000, 100));
  });

  it('takes the event ticker from the market read', async () => {
    const s = setup({ market: (t) => Promise.resolve(marketOf(t, { eventTicker: 'KXEVENT-26NOV' })) });
    await s.gateway.place(GOOD);
    expect(s.commits[0]?.eventTicker).toBe('KXEVENT-26NOV');
  });

  it('takes the order key from newOrderKey, once for each committed order', async () => {
    const keys = ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002'];
    const next = vi.fn<() => string>();
    next.mockReturnValueOnce(keys[0] ?? '').mockReturnValueOnce(keys[1] ?? '');
    const s = setup({ newOrderKey: next });
    await s.gateway.place(GOOD);
    s.state.now = NOW + IDENTICAL_WINDOW_MS;
    await s.gateway.place(GOOD);
    expect(s.commits.map((c) => c.orderKey)).toEqual(keys);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('does not make an order key for an order that was refused before the commit', async () => {
    const next = vi.fn<() => string>(() => KEY);
    const s = setup({ newOrderKey: next, ordersChecked: () => false });
    await s.gateway.place(GOOD);
    expect(next).not.toHaveBeenCalled();
  });

  it('commits at the core\'s clock', async () => {
    const s = setup();
    s.state.now = NOW + 12_345;
    await s.gateway.place(GOOD);
    expect(s.commits[0]?.atMs).toBe(NOW + 12_345);
    expect(s.localDateCalls).toEqual([NOW + 12_345]);
  });

  describe('with a clock that moves on each call, one instant is taken before the fee read and used throughout', () => {
    /** A clock that answers NOW, NOW + 1000, NOW + 2000, ... on successive calls. */
    function movingClock(): { now: () => number } {
      let n = 0;
      return { now: () => NOW + 1000 * n++ };
    }

    it('gives the fee read the instant the commit carries', async () => {
      const seen: number[] = [];
      const s = setup({
        ...movingClock(),
        feeOf: () => Promise.resolve({ eventTicker: 'KXTEST', largestSince: (ms) => (seen.push(ms), MULTIPLIER) }),
      });
      expect((await s.gateway.place(GOOD)).kind).toBe('placed');
      expect(seen).toHaveLength(1);
      expect(s.commits[0]?.atMs).toBe(seen[0]);
      expect(seen[0]).toBe(NOW);
    });

    it('works the local date out from the instant the commit carries', async () => {
      const s = setup(movingClock());
      expect((await s.gateway.place(GOOD)).kind).toBe('placed');
      expect(s.localDateCalls).toHaveLength(1);
      expect(s.commits[0]?.atMs).toBe(s.localDateCalls[0]);
      expect(s.localDateCalls[0]).toBe(NOW);
    });

    it('commits the instant taken before the fee read, not a later one', async () => {
      const seen: number[] = [];
      const s = setup({
        ...movingClock(),
        feeOf: () => Promise.resolve({ eventTicker: 'KXTEST', largestSince: (ms) => (seen.push(ms), MULTIPLIER) }),
      });
      await s.gateway.place(GOOD);
      expect(s.commits[0]?.atMs).toBe(NOW);
      expect(seen).toEqual([NOW]);
      expect(s.localDateCalls).toEqual([NOW]);
    });
  });

  it('asks the market and the fee for the intent\'s ticker, once each', async () => {
    const s = setup();
    await s.gateway.place({ ...GOOD, ticker: 'KXTEST-2' });
    expect(s.marketCalls).toEqual(['KXTEST-2']);
    expect(s.feeCalls).toEqual(['KXTEST-2']);
  });

  it('prices the fee with the multiplier the fee read gave', async () => {
    const bigger = parseExactDecimal('0.14');
    if (bigger === null) throw new Error('test setup');
    const s = setup({ feeOf: () => Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => bigger }) });
    await s.gateway.place(GOOD);
    expect(s.commits[0]?.maxFee).toBe(maxOrderFee(bigger, 'bid', 100, 100));
    expect(s.commits[0]?.maxFee).not.toBe(maxOrderFee(MULTIPLIER, 'bid', 100, 100));
  });

  it('writes a refusal\'s line even when the log throws, and still refuses', async () => {
    const s = setup({
      log: () => {
        throw new Error('disk full');
      },
      synthetic: true,
    });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'simulated' });
  });

  it('never rejects: a stand-in that throws from the stopping state gives a refusal', async () => {
    const s = setup({
      stopping: {
        isStopping: () => {
          throw new Error('boom');
        },
        onChange: () => () => undefined,
      },
    });
    await expectRefused(s, GOOD, 'store-failed');
  });
});

/** Timers the test fires by hand: the deadline's `setTimer` and `clearTimer`. */
function fakeTimers() {
  const timers: { fn: () => void; ms: number; cleared: boolean; fired: boolean }[] = [];
  return {
    timers,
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

describe('the gateway: each read of the checks has a deadline', () => {
  /** The four reads, each as a stand-in that never answers (`first` true: only its first call) or is answered by hand. */
  const reads: {
    name: string;
    reason: GatewayRefusal;
    /** Which of the checks' timers this read's is (the reads before it answered and cleared theirs; the netting setting's timer comes first, then the exchange status's, both before the market, and the five exposure reads sit between the market and the fee). */
    index: number;
    stall: (d: { promise: Promise<unknown> }) => Overrides;
    stallFirst: () => Overrides;
    late: unknown;
  }[] = (() => {
    const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
    return [
      {
        name: 'market',
        reason: 'market-unreadable',
        index: 2,
        stall: (d) => ({ market: () => d.promise as Promise<Market> }),
        stallFirst: () => {
          let n = 0;
          return { market: (t) => (++n === 1 ? never<Market>() : Promise.resolve(marketOf(t))) };
        },
        late: marketOf('KXTEST-1'),
      },
      {
        name: 'fee',
        reason: 'unpriced',
        index: 8,
        stall: (d) => ({ feeOf: () => d.promise as Promise<MarketFee> }),
        stallFirst: () => {
          let n = 0;
          return { feeOf: () => (++n === 1 ? never<MarketFee>() : Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER })) };
        },
        late: { eventTicker: 'KXTEST', largestSince: () => MULTIPLIER },
      },
      {
        name: 'latest date',
        reason: 'store-failed',
        index: 9,
        stall: (d) => ({ ledger: { latestLocalDate: () => d.promise as Promise<string | undefined> } }),
        stallFirst: () => {
          let n = 0;
          return { ledger: { latestLocalDate: () => (++n === 1 ? never<string | undefined>() : Promise.resolve(undefined)) } };
        },
        late: undefined,
      },
      {
        name: 'day\'s cost',
        reason: 'store-failed',
        index: 10,
        stall: (d) => ({ ledger: { dayCost: () => d.promise as Promise<number> } }),
        stallFirst: () => {
          let n = 0;
          return { ledger: { dayCost: () => (++n === 1 ? never<number>() : Promise.resolve(0)) } };
        },
        late: 0,
      },
    ];
  })();

  function holdOpen() {
    let resolve!: (v: unknown) => void;
    const promise = new Promise<unknown>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it('the deadline is 20 s', () => {
    expect(READ_DEADLINE_MS).toBe(20_000);
  });

  for (const read of reads) {
    it(`the ${read.name} read that never answers: its timer is set for 20 s, and when it fires the order is refused (${read.reason}) with nothing committed or sent`, async () => {
      const ft = fakeTimers();
      const d = holdOpen();
      const next = vi.fn<() => string>(() => KEY);
      const s = setup({ ...read.stall(d), setTimer: ft.setTimer, clearTimer: ft.clearTimer, newOrderKey: next });
      const result = s.gateway.place(GOOD);
      await settle();
      // the reads before it answered, and cleared their timers; this one's waits
      expect(ft.timers).toHaveLength(read.index + 1);
      expect(ft.timers.slice(0, read.index).every((t) => t.cleared && !t.fired && t.ms === READ_DEADLINE_MS)).toBe(true);
      const waiting = ft.waiting();
      expect(waiting).toHaveLength(1);
      expect(waiting[0]?.ms).toBe(READ_DEADLINE_MS);
      expect(s.logs).toEqual([]);
      ft.fire(waiting[0]!);
      expect(await result).toEqual({ kind: 'refused', reason: read.reason });
      expect(s.logs).toEqual([refusedLine(read.reason)]);
      expect(s.created).toEqual([]);
      expect(s.recorded).toEqual([]);
      expect(s.commits).toEqual([]);
      expect(next).not.toHaveBeenCalled();
    });

    it(`the ${read.name} read's late answer, after the refusal, changes nothing`, async () => {
      const ft = fakeTimers();
      const d = holdOpen();
      const s = setup({ ...read.stall(d), setTimer: ft.setTimer, clearTimer: ft.clearTimer });
      const result = s.gateway.place(GOOD);
      await settle();
      ft.fire(ft.waiting()[0]!);
      expect(await result).toEqual({ kind: 'refused', reason: read.reason });
      d.resolve(read.late);
      await settle();
      expect(s.logs).toEqual([refusedLine(read.reason)]);
      expect(s.commits).toEqual([]);
      expect(s.created).toEqual([]);
      expect(s.recorded).toEqual([]);
    });

    it(`the ${read.name} read that never answers does not hold a later place: it waits its turn only until the first's deadline`, async () => {
      const ft = fakeTimers();
      const s = setup({ ...read.stallFirst(), setTimer: ft.setTimer, clearTimer: ft.clearTimer });
      const first = s.gateway.place(GOOD);
      const second = s.gateway.place(GOOD);
      await settle();
      expect(s.commits).toEqual([]);
      const waiting = ft.waiting();
      expect(waiting).toHaveLength(1);
      ft.fire(waiting[0]!);
      expect(await first).toEqual({ kind: 'refused', reason: read.reason });
      expect(await second).toEqual({ kind: 'placed', orderKey: KEY, orderId: 'order-1' });
      expect(s.commits).toHaveLength(1);
    });

    it(`a place after the ${read.name} read timed out is not held: its own read is made and answered`, async () => {
      const ft = fakeTimers();
      const s = setup({ ...read.stallFirst(), setTimer: ft.setTimer, clearTimer: ft.clearTimer });
      const first = s.gateway.place(GOOD);
      await settle();
      ft.fire(ft.waiting()[0]!);
      expect(await first).toEqual({ kind: 'refused', reason: read.reason });
      expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    });
  }

  it('a read that answers first clears its timer, and the timer firing later changes nothing', async () => {
    const ft = fakeTimers();
    const s = setup({ setTimer: ft.setTimer, clearTimer: ft.clearTimer });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    // the netting setting, the exchange status, the market, the five exposure reads (timestamp, positions, two resting-order lists, the store's open orders), the fee, the latest date, the day's cost
    expect(ft.timers).toHaveLength(11);
    expect(ft.timers.every((t) => t.ms === READ_DEADLINE_MS && t.cleared && !t.fired)).toBe(true);
    expect(ft.waiting()).toEqual([]);
    for (const t of ft.timers) t.fn();
    await settle();
    expect(s.logs).toEqual(['gateway: an order was placed']);
    expect(s.commits).toHaveLength(1);
  });

  it('a read that rejects clears its timer too', async () => {
    const ft = fakeTimers();
    const s = setup({ market: () => Promise.reject(new Error('down')), setTimer: ft.setTimer, clearTimer: ft.clearTimer });
    await expectRefused(s, GOOD, 'market-unreadable');
    // the netting setting's and the exchange status's come first; the market's is the third
    expect(ft.timers).toHaveLength(3);
    expect(ft.timers[2]).toMatchObject({ ms: READ_DEADLINE_MS, cleared: true, fired: false });
  });

  it('a read that throws at once clears its timer too', async () => {
    const ft = fakeTimers();
    const s = setup({
      feeOf: () => {
        throw new Error('sync');
      },
      setTimer: ft.setTimer,
      clearTimer: ft.clearTimer,
    });
    await expectRefused(s, GOOD, 'unpriced');
    expect(ft.timers.every((t) => t.cleared && !t.fired)).toBe(true);
  });

  it('a timer that cannot be set leaves the read awaited without a deadline: the order goes through', async () => {
    const s = setup({
      setTimer: () => {
        throw new Error('no timers');
      },
    });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });

  it('a timer that cannot be cleared harms nothing', async () => {
    const s = setup({
      clearTimer: () => {
        throw new Error('no timers');
      },
    });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.logs).toEqual(['gateway: an order was placed']);
  });

  it('a timer that cannot be set is never cleared', async () => {
    const cleared: unknown[] = [];
    const s = setup({
      setTimer: () => {
        throw new Error('no timers');
      },
      clearTimer: (t) => void cleared.push(t),
    });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(cleared).toEqual([]);
  });

  it('uses the real timers when none are injected: a read that answers is not slowed', async () => {
    const s = setup();
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });

  it('with the real timers, a market read that answers after about 20 ms is still waited for (the deadline is not immediate)', async () => {
    const s = setup({ market: (t) => new Promise<Market>((resolve) => setTimeout(() => resolve(marketOf(t)), 20)) });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.commits).toHaveLength(1);
  });
});

describe('the gateway: everything checked again right before the commit', () => {
  /** The reads change one thing, as they would while taking time. */
  function after(where: 'market' | 'feeOf' | 'dayCost', during: () => void): Overrides {
    if (where === 'market') {
      return {
        market: (t) => {
          during();
          return Promise.resolve(marketOf(t));
        },
      };
    }
    if (where === 'feeOf') {
      return {
        feeOf: () => {
          during();
          return Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER });
        },
      };
    }
    return {
      ledger: {
        dayCost: () => {
          during();
          return Promise.resolve(0);
        },
      },
    };
  }

  for (const where of ['market', 'feeOf', 'dayCost'] as const) {
    it(`refuses (private-feed-down) when the private feed goes down during the ${where} read`, async () => {
      let live = true;
      const next = vi.fn<() => string>(() => KEY);
      const s = setup({ privateLive: () => live, newOrderKey: next, ...after(where, () => (live = false)) });
      await expectRefused(s, GOOD, 'private-feed-down');
      expect(next).not.toHaveBeenCalled();
    });

  }

  // the day's orders are first looked at after the market read, so only the later reads fall between the two looks
  for (const where of ['feeOf', 'dayCost'] as const) {
    it(`refuses (orders-not-checked) when the day's orders stop being known during the ${where} read`, async () => {
      let checked = true;
      const s = setup({ ordersChecked: () => checked, ...after(where, () => (checked = false)) });
      await expectRefused(s, GOOD, 'orders-not-checked');
    });

    it(`refuses (orders-not-checked) when the ledger stops being ready during the ${where} read`, async () => {
      let ready = true;
      const base = after(where, () => (ready = false));
      const s = setup({ ...base, ledger: { isReady: () => ready, ...base.ledger } });
      await expectRefused(s, GOOD, 'orders-not-checked');
    });
  }

  it('refuses (orders-not-checked) when the day\'s orders stop being known after the first look, during the day\'s cost read', async () => {
    let checkedCalls = 0;
    const s = setup({
      // true at the first look (before the fee), false at the second (right before the commit)
      ordersChecked: () => ++checkedCalls === 1,
    });
    await expectRefused(s, GOOD, 'orders-not-checked');
    expect(checkedCalls).toBe(2);
    expect(s.feeCalls).toEqual(['KXTEST-1']);
    expect(s.dayCostCalls).toEqual([TODAY]);
  });

  it('refuses (orders-not-checked) when the ledger stops being ready after the first look', async () => {
    let readyCalls = 0;
    const s = setup({ ledger: { isReady: () => ++readyCalls === 1 } });
    await expectRefused(s, GOOD, 'orders-not-checked');
    expect(readyCalls).toBe(2);
    expect(s.dayCostCalls).toEqual([TODAY]);
  });

  it('refuses (orders-not-checked) when the day\'s orders answer true at the first look and undefined (not false) at the second', async () => {
    for (const second of [undefined, 1, 'true'] as unknown[]) {
      let calls = 0;
      const s = setup({ ordersChecked: () => (++calls === 1 ? true : (second as boolean)) });
      await expectRefused(s, GOOD, 'orders-not-checked');
      expect(calls).toBe(2);
    }
  });

  it('refuses (orders-not-checked) when the ledger answers ready at the first look and undefined (not false) at the second', async () => {
    for (const second of [undefined, 1, 'true'] as unknown[]) {
      let calls = 0;
      const s = setup({ ledger: { isReady: () => (++calls === 1 ? true : (second as boolean)) } });
      await expectRefused(s, GOOD, 'orders-not-checked');
      expect(calls).toBe(2);
    }
  });

  it('refuses (private-feed-down) when the private feed answers true at the first look and not exactly true at the second', async () => {
    for (const second of [false, undefined, 1, 'true'] as unknown[]) {
      let calls = 0;
      const s = setup({ privateLive: () => (++calls === 1 ? true : (second as boolean)) });
      await expectRefused(s, GOOD, 'private-feed-down');
      expect(calls).toBe(2);
    }
  });

  it('refuses (no-order-group) when the group answers the same at the first look and something that is not the same group at the second', async () => {
    for (const second of ['group-2', undefined, '']) {
      let calls = 0;
      const s = setup({ groups: { orderGroupId: () => (++calls === 1 ? 'group-1' : second), onOrderRefused: () => undefined } });
      await expectRefused(s, GOOD, 'no-order-group');
    }
  });

  it('refuses (stopping) when the stopping state answers false at the first look and not exactly false at the second', async () => {
    for (const second of [true, undefined, null, 0, 'false'] as unknown[]) {
      let calls = 0;
      const s = setup({ stopping: { isStopping: () => (++calls === 1 ? false : (second as boolean)), onChange: () => () => undefined } });
      await expectRefused(s, GOOD, 'stopping');
      expect(calls).toBe(2);
    }
  });

  it('the second look is in the order stopping, group, private feed, day\'s orders: the first of several changes names the refusal', async () => {
    const state = { stopping: false, groupId: 'group-1', live: true, checked: true };
    const change = (...keys: ('stopping' | 'groupId' | 'live' | 'checked')[]): void => {
      for (const k of keys) {
        if (k === 'stopping') state.stopping = true;
        if (k === 'groupId') state.groupId = 'group-2';
        if (k === 'live') state.live = false;
        if (k === 'checked') state.checked = false;
      }
    };
    const make = (keys: ('stopping' | 'groupId' | 'live' | 'checked')[]) => {
      state.stopping = false;
      state.groupId = 'group-1';
      state.live = true;
      state.checked = true;
      return setup({
        stopping: { isStopping: () => state.stopping, onChange: () => () => undefined },
        groups: { orderGroupId: () => state.groupId, onOrderRefused: () => undefined },
        privateLive: () => state.live,
        ordersChecked: () => state.checked,
        // changed during the last read, after the first looks
        ledger: {
          dayCost: () => {
            change(...keys);
            return Promise.resolve(0);
          },
        },
      });
    };
    await expectRefused(make(['stopping', 'groupId', 'live', 'checked']), GOOD, 'stopping');
    await expectRefused(make(['groupId', 'live', 'checked']), GOOD, 'no-order-group');
    await expectRefused(make(['live', 'checked']), GOOD, 'private-feed-down');
    await expectRefused(make(['checked']), GOOD, 'orders-not-checked');
  });

  it('commits when nothing changed between the first look and the second', async () => {
    const s = setup();
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.commits).toHaveLength(1);
  });
});

describe('the gateway: the stopping state is fail-closed', () => {
  it('refuses (stopping) when isStopping answers anything but exactly false', async () => {
    for (const answer of [true, undefined, null, 0, 1, '', 'false', {}, Number.NaN] as unknown[]) {
      const s = setup({ stopping: { isStopping: () => answer as boolean, onChange: () => () => undefined } });
      await expectRefused(s, GOOD, 'stopping');
      expect(s.marketCalls).toEqual([]);
    }
  });

  it('goes through only on a plain false', async () => {
    const s = setup({ stopping: { isStopping: () => false, onChange: () => () => undefined } });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });
});

describe('the gateway: the tick grid is the YES price on the wire', () => {
  const bands = (priceRanges: unknown) => ({ market: (t: string) => Promise.resolve(marketOf(t, { priceRanges })) });
  // YES prices up to $0.50 are on a $0.01 grid; above it only $0.05 steps are
  const LOW_ONLY = [{ start: 0, end: 5000, step: 100 }];

  it('refuses a NO buy whose own price is on the grid but whose yes price (10000 - price) is not', async () => {
    // NO at 3000 is YES at 7000: outside the only band, though 3000 is inside it
    const s = setup(bands(LOW_ONLY));
    await expectRefused(s, { ...GOOD, side: 'no', action: 'buy', price: 3000 }, 'off-grid');
    expect(s.feeCalls).toEqual([]);
  });

  it('takes a NO buy whose yes price is on the grid though its own price is outside every band', async () => {
    // NO at 7000 is YES at 3000: inside the band, though 7000 is outside it
    const s = setup(bands(LOW_ONLY));
    s.state.mid = 3000;
    const r = await s.gateway.place({ ...GOOD, side: 'no', action: 'buy', price: 7000 });
    expect(r.kind).toBe('placed');
    expect(s.commits[0]?.yesPrice).toBe(3000);
  });

  it('judges a NO sell the same way (its yes price is on the wire)', async () => {
    const s = setup(bands(LOW_ONLY));
    await expectRefused(s, { ...GOOD, side: 'no', action: 'sell', price: 3000 }, 'off-grid');
    const t = setup(bands(LOW_ONLY));
    t.state.mid = 3000;
    expect((await t.gateway.place({ ...GOOD, side: 'no', action: 'sell', price: 7000 })).kind).toBe('placed');
  });

  it('judges a YES order by its own price', async () => {
    const s = setup(bands(LOW_ONLY));
    await expectRefused(s, { ...GOOD, side: 'yes', action: 'buy', price: 7000 }, 'off-grid');
    const t = setup(bands(LOW_ONLY));
    t.state.mid = 3000;
    expect((await t.gateway.place({ ...GOOD, side: 'yes', action: 'buy', price: 3000 })).kind).toBe('placed');
  });

  it('judges the yes price against each band\'s steps: NO at 3100 is YES at 6900, off a $0.05 step from 5000', async () => {
    const ranges = [
      { start: 0, end: 5000, step: 100 },
      { start: 5000, end: 10000, step: 500 },
    ];
    const s = setup(bands(ranges));
    await expectRefused(s, { ...GOOD, side: 'no', action: 'buy', price: 3100 }, 'off-grid');
    const t = setup(bands(ranges));
    t.state.mid = 7000;
    // NO at 3000 is YES at 7000: on the $0.05 steps of the second band
    expect((await t.gateway.place({ ...GOOD, side: 'no', action: 'buy', price: 3000 })).kind).toBe('placed');
  });

  it('counts bands that are not an array as unknown bands: off-grid', async () => {
    for (const priceRanges of [{ start: 0, end: 10000, step: 100 }, 'bands', 5, true, undefined, null]) {
      const s = setup(bands(priceRanges));
      await expectRefused(s, GOOD, 'off-grid');
    }
  });

  it('counts a band that cannot be used as unknown bands: off-grid', async () => {
    for (const priceRanges of [[{ start: 0, end: 10000, step: 0 }], [{ start: 5000, end: 100, step: 100 }], [{ start: 0, end: 10000, step: 1.5 }]]) {
      const s = setup(bands(priceRanges));
      await expectRefused(s, GOOD, 'off-grid');
    }
  });
});

describe('the gateway: the identical-order rule counts from the time taken right after the commit', () => {
  /** A clock, and a commit that takes `commitMs` of it. */
  function slowCommit(commitMs: number) {
    const clock = { now: NOW };
    const s = setup({
      now: () => clock.now,
      ledger: {
        commitOrder: (input) => {
          clock.now += commitMs;
          void input;
          return Promise.resolve('committed');
        },
      },
    });
    return { s, clock };
  }

  it('a second order is identical while the first is within 5 s of the time taken after its commit, though not of the time it was checked', async () => {
    const { s, clock } = slowCommit(4000);
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    // the first was checked at NOW and committed (recorded) at NOW + 4000
    clock.now = NOW + 8000;
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'identical' });
  });

  it('allows the second at exactly 5 s after the time taken after the commit, refuses it a millisecond sooner', async () => {
    const { s, clock } = slowCommit(4000);
    await s.gateway.place(GOOD);
    const recordedAt = NOW + 4000;
    clock.now = recordedAt + IDENTICAL_WINDOW_MS - 1;
    // (the second's own commit also takes 4 s, but it is refused before it)
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'identical' });
    clock.now = recordedAt + IDENTICAL_WINDOW_MS;
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });

  it('compares strictly: an order recorded exactly 5 s before the check is no longer recent', async () => {
    const { s, clock } = slowCommit(0);
    await s.gateway.place(GOOD);
    clock.now = NOW + IDENTICAL_WINDOW_MS;
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });

  it('takes the window from the time at the check, after the reads: a day\'s cost read that takes 3 s counts', async () => {
    const clock = { now: NOW };
    const s = setup({
      now: () => clock.now,
      ledger: {
        dayCost: () => {
          clock.now += 3000;
          return Promise.resolve(0);
        },
      },
    });
    await s.gateway.place(GOOD);
    // the first was recorded at NOW + 3000 (its reads took 3 s). The second starts at NOW + 7000 and its own reads take 3 s: the window is
    // taken at the check, NOW + 10000 - 5 s = NOW + 5000, which the first's NOW + 3000 is before; taken before the reads (NOW + 2000) it would not be
    clock.now = NOW + 7000;
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    // a second that starts at NOW + 3500 is checked at NOW + 6500, and the first (NOW + 3000) is within 5 s of that
    const t = setup({
      now: () => clock2.now,
      ledger: {
        dayCost: () => {
          clock2.now += 3000;
          return Promise.resolve(0);
        },
      },
    });
    const clock2 = { now: NOW };
    await t.gateway.place(GOOD);
    clock2.now = NOW + 3500;
    expect(await t.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'identical' });
  });
});
