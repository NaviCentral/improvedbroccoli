/**
 * The order gateway's audit rows (gateway.ts, the `audit` option; step 9c-iii, KaDesk's decision 43 point 6): one row for each `place` and each `cancel`,
 * with its outcome; the fields of each; no price or count in a row; a throwing `audit` changes no result; nothing breaks without `audit`.
 * Every check passes here unless a test makes it fail.
 */
import { describe, expect, it } from 'vitest';
import { parseExactDecimal } from '../kalshi/decimal';
import type { CancelOutcome, CreateOutcome, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { AuditInput, CommittedOrder, OrderCommitInput, OrderCommitResult } from '../ledger/types';
import { createGateway, type GatewayLedger, type GatewayOptions } from './gateway';

const NOW = 1_700_000_000_000;
const DATE = '2026-11-18';
/** A key in improvedbroccoli's own form (a lower-case UUID), the only form a cancel row carries. */
const K1 = '0a1b2c3d-0000-4000-8000-000000000001';
const intentOf =(n: number) => ({ ticker: `KXTEST-${n}`, side: 'yes', action: 'buy', price: 100, count: 100 }) as const;

type Overrides = Partial<Omit<GatewayOptions, 'ledger' | 'orders'>> & { ledger?: Partial<GatewayLedger>; orders?: Partial<GatewayOptions['orders']> };

function setup(overrides: Overrides = {}) {
  const s = {
    creates: [] as OrderRequest[],
    cancels: [] as string[],
    commits: [] as OrderCommitInput[],
    rows: [] as AuditInput[],
    queue: [] as CreateOutcome[],
    cancelQueue: [] as CancelOutcome[],
    orders: new Map<string, CommittedOrder>(),
    latched: false,
    locked: false,
  };
  const { ledger: ledgerOverrides, orders: ordersOverrides, ...rest } = overrides;
  const options: GatewayOptions = {
    environment: 'production',
    productionOrdersOn: () => true,
    synthetic: false,
    orders: {
      getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      create: async (request) => {
        s.creates.push(request);
        return s.queue.shift() ?? { kind: 'placed', orderId: `ORD${s.creates.length}`, fillCount: 0, remainingCount: 100, tsMs: 1 };
      },
      cancel: async (orderId) => {
        s.cancels.push(orderId);
        return s.cancelQueue.shift() ?? { kind: 'canceled', reducedBy: 100 };
      },
      ...ordersOverrides,
    },
    latch: { isLatched: () => s.latched, onChange: () => () => undefined },
    tradingLocked: () => s.locked,
    groups: { orderGroupId: () => 'GRP1', onOrderRefused: () => undefined },
    ledger: {
      isReady: () => true,
      commitOrder: async (input): Promise<OrderCommitResult> => {
        s.commits.push(input);
        return 'committed';
      },
      dayCost: async () => s.commits.reduce((sum, c) => sum + c.maxCost + c.maxFee, 0),
      latestLocalDate: async () => undefined,
      getOrder: async (key) => s.orders.get(key),
      openOrders: async () => [],
      ...ledgerOverrides,
    },
    steps: { record: () => undefined },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 100, bestAsk: 300 }),
    market: async (ticker) => ({ ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] }) as unknown as Market,
    feeOf: async () => ({ eventTicker: 'KXTEST', largestSince: () => parseExactDecimal('0.07')! }),
    portfolio: {
      positions: async () => ({ markets: [], events: [] }),
      userDataTimestamp: async () => NOW + 60_000,
    },
    account: () => 0,
    exchangeStatus: async () => ({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: async () => [{ exchangeIndex: null, enabled: false }],
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: () => undefined,
    audit: (row) => {
      s.rows.push(row);
    },
    now: () => NOW,
    alarmNow: () => 0,
    localDate: () => DATE,
    newOrderKey: (() => {
      let n = 0;
      return () => {
        n += 1;
        return `key-${n}`;
      };
    })(),
    ...rest,
  };
  return { s, gateway: createGateway(options) };
}

type Setup = ReturnType<typeof setup>;

/** A improvedbroccoli order the store holds, accepted by Kalshi: `cancel(K1)` sends a cancel for it. */
const holdOrder = (s: Setup['s'], state = 'accepted'): void => {
  s.orders.set(K1, { orderKey: K1, source: 'improvedbroccoli', ticker: 'KXTEST-1', state, orderId: 'ORD-K1' } as unknown as CommittedOrder);
};

describe('one row for each place', () => {
  it('a placed order: its key, its market and `placed`, and no code', async () => {
    const x = setup();
    expect(await x.gateway.place(intentOf(1))).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'intent', ticker: 'KXTEST-1', orderKey: 'key-1', outcome: 'placed' }]);
  });

  it('an order Kalshi refused with proof nothing was placed: `not-placed`, its key and Kalshi\'s code', async () => {
    const x = setup();
    x.s.queue.push({ kind: 'refused', status: 400, code: 'invalid_order' as never });
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'invalid_order' });
    expect(x.s.rows).toEqual([
      { atMs: NOW, source: 'core', kind: 'intent', ticker: 'KXTEST-1', orderKey: 'key-1', outcome: 'not-placed', code: 'invalid_order' },
    ]);
  });

  it('an unknown outcome with no code: `unknown`, its key, and no code field', async () => {
    const x = setup();
    x.s.queue.push({ kind: 'unknown' });
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'intent', ticker: 'KXTEST-1', orderKey: 'key-1', outcome: 'unknown' }]);
    expect('code' in x.s.rows[0]!).toBe(false);
  });

  it('an unknown outcome with a code (a refusal that proves nothing): `unknown` with the code', async () => {
    const x = setup();
    x.s.queue.push({ kind: 'refused', status: 500, code: 'internal_error' as never });
    const result = await x.gateway.place(intentOf(1));
    expect(result).toEqual({ kind: 'unknown', orderKey: 'key-1', code: 'internal_error' });
    expect(x.s.rows).toEqual([
      { atMs: NOW, source: 'core', kind: 'intent', ticker: 'KXTEST-1', orderKey: 'key-1', outcome: 'unknown', code: 'internal_error' },
    ]);
  });

  it('an order the create throws on: `unknown`, its key', async () => {
    const x = setup({
      orders: {
        create: async () => {
          throw new Error('boom');
        },
      },
    });
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'intent', ticker: 'KXTEST-1', orderKey: 'key-1', outcome: 'unknown' }]);
  });

  it('a refusal by a check: `refused`, the reason as the code, the market, no key', async () => {
    const x = setup();
    x.s.locked = true;
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'locked' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'intent', ticker: 'KXTEST-1', outcome: 'refused', code: 'locked' }]);
    expect('orderKey' in x.s.rows[0]!).toBe(false);
  });

  it('a refusal after some reads (the market is not active) has its reason and no key', async () => {
    const x = setup({ market: async (ticker) => ({ ticker, eventTicker: 'KXTEST', status: 'closed', priceRanges: [] }) as unknown as Market });
    expect(await x.gateway.place(intentOf(2))).toEqual({ kind: 'refused', reason: 'market-not-active' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'intent', ticker: 'KXTEST-2', outcome: 'refused', code: 'market-not-active' }]);
  });

  it('a malformed intent: `refused`, `malformed`, no market and no key', async () => {
    const x = setup();
    expect(await x.gateway.place({ ...intentOf(1), count: 0 })).toEqual({ kind: 'refused', reason: 'malformed' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'intent', outcome: 'refused', code: 'malformed' }]);
    expect('ticker' in x.s.rows[0]!).toBe(false);
    expect('orderKey' in x.s.rows[0]!).toBe(false);
  });

  it.each([['null', null], ['text', 'hello'], ['an array', []], ['undefined', undefined]])('%s is malformed, with one row and no market', async (_n, raw) => {
    const x = setup();
    expect(await x.gateway.place(raw)).toEqual({ kind: 'refused', reason: 'malformed' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'intent', outcome: 'refused', code: 'malformed' }]);
  });

  it('a gateway that has stopped: `refused`, `stopped`, with the market', async () => {
    const x = setup();
    x.gateway.stop();
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'intent', ticker: 'KXTEST-1', outcome: 'refused', code: 'stopped' }]);
  });

  it('a commit that fails: `refused`, `store-failed`, no key (nothing was sent)', async () => {
    const x = setup({
      ledger: {
        commitOrder: async () => {
          throw new Error('store');
        },
      },
    });
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(x.s.creates).toEqual([]);
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'intent', ticker: 'KXTEST-1', outcome: 'refused', code: 'store-failed' }]);
  });

  it('a place that rejects inside (the day\'s cost read throws): one row, `refused`, `store-failed`', async () => {
    const x = setup({
      ledger: {
        latestLocalDate: async () => {
          throw new Error('store');
        },
      },
    });
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(x.s.rows).toHaveLength(1);
    expect(x.s.rows[0]).toMatchObject({ kind: 'intent', outcome: 'refused', code: 'store-failed' });
  });

  it('a check that throws something unexpected is caught as store-failed, with one row', async () => {
    const x = setup({
      latch: {
        isLatched: () => {
          throw new Error('latch');
        },
        onChange: () => () => undefined,
      },
    });
    const result = await x.gateway.place(intentOf(1));
    expect(result).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'intent', ticker: 'KXTEST-1', outcome: 'refused', code: 'store-failed' }]);
  });

  it('each call gets its own row, in the order of the calls, with the clock at its result', async () => {
    let t = NOW;
    const x = setup({ now: () => t++ });
    await x.gateway.place(intentOf(1));
    x.s.locked = true;
    await x.gateway.place(intentOf(2));
    await x.gateway.place(null);
    expect(x.s.rows.map((r) => [r.ticker, r.outcome, r.code])).toEqual([
      ['KXTEST-1', 'placed', undefined],
      ['KXTEST-2', 'refused', 'locked'],
      [undefined, 'refused', 'malformed'],
    ]);
    expect(x.s.rows[0]!.atMs).toBeGreaterThanOrEqual(NOW);
    expect(x.s.rows[1]!.atMs).toBeGreaterThanOrEqual(x.s.rows[0]!.atMs);
  });

  it('two orders placed at once get a row each', async () => {
    const x = setup();
    const [a, b] = await Promise.all([x.gateway.place(intentOf(1)), x.gateway.place(intentOf(2))]);
    expect(a.kind).toBe('placed');
    expect(b.kind).toBe('placed');
    expect(x.s.rows.map((r) => [r.ticker, r.orderKey, r.outcome])).toEqual([
      ['KXTEST-1', 'key-1', 'placed'],
      ['KXTEST-2', 'key-2', 'placed'],
    ]);
  });
});

describe('one row for each cancel', () => {
  it('a confirmed cancel: `canceled`, the key and the market, no code', async () => {
    const x = setup();
    holdOrder(x.s);
    expect(await x.gateway.cancel(K1)).toEqual({ kind: 'canceled' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', orderKey: K1, ticker: 'KXTEST-1', outcome: 'canceled' }]);
  });

  it('a cancel Kalshi does not confirm (refused): `not-confirmed`', async () => {
    const x = setup();
    holdOrder(x.s);
    x.s.cancelQueue.push({ kind: 'refused', status: 404, code: 'not_found' as never });
    expect(await x.gateway.cancel(K1)).toEqual({ kind: 'not-confirmed' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', orderKey: K1, ticker: 'KXTEST-1', outcome: 'not-confirmed' }]);
  });

  it('a cancel whose outcome is unknown, or that throws: `not-confirmed`, one row each', async () => {
    const x = setup();
    holdOrder(x.s);
    x.s.cancelQueue.push({ kind: 'unknown' });
    expect(await x.gateway.cancel(K1)).toEqual({ kind: 'not-confirmed' });
    const y = setup({
      orders: {
        cancel: async () => {
          throw new Error('boom');
        },
      },
    });
    holdOrder(y.s);
    expect(await y.gateway.cancel(K1)).toEqual({ kind: 'not-confirmed' });
    expect(x.s.rows.map((r) => r.outcome)).toEqual(['not-confirmed']);
    expect(y.s.rows.map((r) => r.outcome)).toEqual(['not-confirmed']);
  });

  it('a cancel of an order this run sent, which the store does not have yet: `canceled` with the market from the send', async () => {
    const x = setup({ newOrderKey: () => K1 });
    expect((await x.gateway.place(intentOf(4))).kind).toBe('placed');
    expect(await x.gateway.cancel(K1)).toEqual({ kind: 'canceled' });
    expect(x.s.rows.map((r) => [r.kind, r.orderKey, r.ticker, r.outcome])).toEqual([
      ['intent', K1, 'KXTEST-4', 'placed'],
      ['cancel', K1, 'KXTEST-4', 'canceled'],
    ]);
  });

  it('no such order: `refused`, `no-such-order`, the key and no market', async () => {
    const x = setup();
    const missing = '0a1b2c3d-0000-4000-8000-0000000000ff';
    expect(await x.gateway.cancel(missing)).toEqual({ kind: 'not-sent', reason: 'no-such-order' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', orderKey: missing, outcome: 'refused', code: 'no-such-order' }]);
    expect('ticker' in x.s.rows[0]!).toBe(false);
  });

  it.each([['a Kalshi-form key', 'kalshi:abc'], ['an upper-case UUID', K1.toUpperCase()], ['an empty key', ''], ['a plain word', 'nope']])(
    'a cancel with %s: the row has no key, and keeps its outcome and code',
    async (_n, key) => {
      const x = setup();
      expect(await x.gateway.cancel(key)).toEqual({ kind: 'not-sent', reason: 'no-such-order' });
      expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', outcome: 'refused', code: 'no-such-order' }]);
      expect('orderKey' in x.s.rows[0]!).toBe(false);
    },
  );

  it('a cancel with a non-UUID key that the store holds and Kalshi confirms: no key in the row, `canceled` and the market', async () => {
    const x = setup();
    x.s.orders.set('kalshi:abc', { orderKey: 'kalshi:abc', source: 'improvedbroccoli', ticker: 'KXTEST-1', state: 'accepted', orderId: 'ORD-X' } as unknown as CommittedOrder);
    expect(await x.gateway.cancel('kalshi:abc')).toEqual({ kind: 'canceled' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', ticker: 'KXTEST-1', outcome: 'canceled' }]);
  });

  it('an order the store holds that is not improvedbroccoli\'s: `refused`, `no-such-order`', async () => {
    const x = setup();
    const e1 = '0a1b2c3d-0000-4000-8000-0000000000e1';
    x.s.orders.set(e1, { orderKey: e1, source: 'external', ticker: 'KXTEST-1', state: 'accepted', orderId: 'ORD-E1' } as unknown as CommittedOrder);
    expect(await x.gateway.cancel(e1)).toEqual({ kind: 'not-sent', reason: 'no-such-order' });
    // Not improvedbroccoli's order: the row does not learn its market either.
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', orderKey: e1, outcome: 'refused', code: 'no-such-order' }]);
    expect('ticker' in x.s.rows[0]!).toBe(false);
    expect(x.s.cancels).toEqual([]);
  });

  it('an order already ended: `refused`, `ended`, with the market', async () => {
    const x = setup();
    holdOrder(x.s, 'canceled');
    expect(await x.gateway.cancel(K1)).toEqual({ kind: 'not-sent', reason: 'ended' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', orderKey: K1, ticker: 'KXTEST-1', outcome: 'refused', code: 'ended' }]);
  });

  it('an order Kalshi has not accepted yet: `refused`, `not-accepted`, with the market', async () => {
    const x = setup();
    x.s.orders.set(K1, { orderKey: K1, source: 'improvedbroccoli', ticker: 'KXTEST-1', state: 'committed' } as unknown as CommittedOrder);
    expect(await x.gateway.cancel(K1)).toEqual({ kind: 'not-sent', reason: 'not-accepted' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', orderKey: K1, ticker: 'KXTEST-1', outcome: 'refused', code: 'not-accepted' }]);
  });

  it('a store that cannot be read, with no send of this run: `refused`, `store-failed`, no market', async () => {
    const x = setup({
      ledger: {
        getOrder: async () => {
          throw new Error('store');
        },
      },
    });
    expect(await x.gateway.cancel(K1)).toEqual({ kind: 'not-sent', reason: 'store-failed' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', orderKey: K1, outcome: 'refused', code: 'store-failed' }]);
  });

  it('a gateway that has stopped: `refused`, `stopped`', async () => {
    const x = setup();
    holdOrder(x.s);
    x.gateway.stop();
    expect(await x.gateway.cancel(K1)).toEqual({ kind: 'not-sent', reason: 'stopped' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', orderKey: K1, outcome: 'refused', code: 'stopped' }]);
    expect(x.s.cancels).toEqual([]);
  });

  it('a key that is not a text: one row, `refused`, `no-such-order`, with no key', async () => {
    const x = setup();
    expect(await x.gateway.cancel(42 as unknown as string)).toEqual({ kind: 'not-sent', reason: 'no-such-order' });
    expect(x.s.rows).toEqual([{ atMs: NOW, source: 'core', kind: 'cancel', outcome: 'refused', code: 'no-such-order' }]);
  });
});

describe('what a row holds', () => {
  it('no row of any outcome has a price or a count, and only the fields of an audit row', async () => {
    const x = setup();
    holdOrder(x.s);
    x.s.queue.push({ kind: 'refused', status: 400, code: 'invalid_order' as never });
    x.s.queue.push({ kind: 'unknown' });
    await x.gateway.place(intentOf(1)); // not-placed
    await x.gateway.place(intentOf(2)); // unknown
    await x.gateway.place(intentOf(3)); // placed
    await x.gateway.place({ ...intentOf(4), price: 0 }); // malformed
    x.s.locked = true;
    await x.gateway.place(intentOf(5)); // refused
    await x.gateway.cancel(K1);
    await x.gateway.cancel('nope');
    expect(x.s.rows).toHaveLength(7);
    const allowed = new Set(['atMs', 'source', 'kind', 'orderKey', 'ticker', 'outcome', 'code']);
    for (const row of x.s.rows) {
      for (const field of Object.keys(row)) expect(allowed.has(field)).toBe(true);
      const text = JSON.stringify(row);
      expect(text).not.toMatch(/price|count|cost|fee|yes_|"100"/i);
      expect(row.source).toBe('core');
      expect(row.atMs).toBe(NOW);
    }
  });
});

describe('a code in the ledger\'s form', () => {
  it.each([
    ['a capital', 'Invalid_Order'],
    ['a dot', 'invalid.order'],
    ['81 characters', 'a'.repeat(81)],
    ['a space', 'invalid order'],
    ['nothing', ''],
  ])('a refusal code with %s is recorded as `other`, and the result keeps the code', async (_n, code) => {
    for (const status of [400, 500]) {
      const x = setup();
      x.s.queue.push({ kind: 'refused', status, code: code as never });
      const result = await x.gateway.place(intentOf(1));
      expect(result).toMatchObject({ orderKey: 'key-1', code });
      expect(x.s.rows).toHaveLength(1);
      expect(x.s.rows[0]).toMatchObject({ kind: 'intent', orderKey: 'key-1', code: 'other' });
    }
  });

  it.each([['a short code', 'invalid_order'], ['a dash and digits', 'err-42_x'], ['80 characters', 'a'.repeat(80)], ['one character', 'x']])(
    'a refusal code with %s is recorded unchanged',
    async (_n, code) => {
      for (const status of [400, 500]) {
        const x = setup();
        x.s.queue.push({ kind: 'refused', status, code: code as never });
        await x.gateway.place(intentOf(1));
        expect(x.s.rows).toHaveLength(1);
        expect(x.s.rows[0]!.code).toBe(code);
      }
    },
  );

  it('the reasons of the gateway\'s own refusals fit and are unchanged', async () => {
    const x = setup();
    x.s.locked = true;
    await x.gateway.place(intentOf(1));
    await x.gateway.place(null);
    await x.gateway.cancel(K1);
    expect(x.s.rows.map((r) => r.code)).toEqual(['locked', 'malformed', 'no-such-order']);
  });
});

describe('an audit that fails changes nothing', () => {
  it('an audit that throws: every place and cancel result is the same as with one that works', async () => {
    const good = setup();
    holdOrder(good.s);
    const bad = setup({
      audit: () => {
        throw new Error('audit');
      },
    });
    holdOrder(bad.s);
    for (const x of [good, bad]) {
      x.s.queue.push({ kind: 'refused', status: 400, code: 'invalid_order' as never });
    }
    const run = async (x: Setup) => {
      const results: unknown[] = [];
      results.push(await x.gateway.place(intentOf(1))); // not-placed
      results.push(await x.gateway.place(intentOf(2))); // placed
      results.push(await x.gateway.place({ nonsense: true })); // malformed
      x.s.locked = true;
      results.push(await x.gateway.place(intentOf(3))); // refused
      results.push(await x.gateway.cancel(K1));
      results.push(await x.gateway.cancel('nope'));
      return results;
    };
    const a = await run(good);
    const b = await run(bad);
    expect(b).toEqual(a);
    expect(good.s.rows).toHaveLength(6);
    expect(bad.s.commits).toEqual(good.s.commits);
    expect(bad.s.creates).toEqual(good.s.creates);
    expect(bad.s.cancels).toEqual(good.s.cancels);
  });

  it('an audit that returns a rejected promise is ignored, with no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const x = setup({ audit: (() => Promise.reject(new Error('audit'))) as unknown as GatewayOptions['audit'] });
      expect((await x.gateway.place(intentOf(1))).kind).toBe('placed');
      await new Promise<void>((r) => setImmediate(r));
      await new Promise<void>((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('without an audit option, orders and cancels work as before', async () => {
    const x = setup({ audit: undefined });
    holdOrder(x.s);
    expect((await x.gateway.place(intentOf(1))).kind).toBe('placed');
    expect(await x.gateway.place(null)).toEqual({ kind: 'refused', reason: 'malformed' });
    expect(await x.gateway.cancel(K1)).toEqual({ kind: 'canceled' });
    expect(await x.gateway.cancel('nope')).toEqual({ kind: 'not-sent', reason: 'no-such-order' });
    expect(x.s.rows).toEqual([]);
  });
});
