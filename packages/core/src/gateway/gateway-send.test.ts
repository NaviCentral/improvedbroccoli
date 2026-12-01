/**
 * The order gateway after its checks (gateway.ts): the send and its outcomes, the steps, the cancel, `stop` and the turn (one order at a
 * time). The checks' refusals are in gateway-checks.test.ts; here every stand-in lets every check pass.
 */
import { describe, expect, it } from 'vitest';
import { parseExactDecimal } from '../kalshi/decimal';
import type { CancelOutcome, CreateOutcome, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from '../ledger/types';
import { COMMIT_LOOKUP_MS, createGateway, DAILY_CAP, type GatewayLedger, type GatewayOptions } from './gateway';

const NOW = 1_700_000_000_000;
const DATE = '2026-11-18';
const INTENT = { ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 100, count: 100 } as const;
const INTENT_2 = { ...INTENT, ticker: 'KXTEST-2' } as const;

const placed = (orderId = 'ORD1'): CreateOutcome => ({ kind: 'placed', orderId, fillCount: 0, remainingCount: 100, tsMs: 1 });
const refusedCreate = (status: number, code: string): CreateOutcome => ({ kind: 'refused', status, code: code as never });

/** A promise settled from outside. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Lets every promise chain that can run, run. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
};

/** Overrides of the gateway's options: the ledger and the order client may be given in part (the rest are the harmless defaults of `setup`). */
type Overrides = Partial<Omit<GatewayOptions, 'ledger' | 'orders'>> & { ledger?: Partial<GatewayLedger>; orders?: Partial<GatewayOptions['orders']> };

function setup(overrides: Overrides = {}) {
  const s = {
    events: [] as string[],
    creates: [] as { request: OrderRequest; mayStillSend: boolean | undefined; options: { mayStillSend?: () => boolean } | undefined }[],
    cancels: [] as { orderId: string; ticker: string; priority: string | undefined }[],
    commits: [] as OrderCommitInput[],
    steps: [] as OrderStepInput[][],
    refusals: [] as { groupId: string; code: string }[],
    logs: [] as string[],
    markets: [] as string[],
    dayCostDates: [] as string[],
    orders: new Map<string, CommittedOrder>(),
    queue: [] as CreateOutcome[],
    cancelQueue: [] as CancelOutcome[],
    stopping: false,
    group: 'GRP1' as string | undefined,
    base: 0,
    /** Runs inside `create`, before `mayStillSend` is asked. */
    onCreate: undefined as undefined | (() => void),
    keys: 0,
  };
  const { ledger: ledgerOverrides, orders: ordersOverrides, ...rest } = overrides;
  const options: GatewayOptions = {
    environment: 'production',
    synthetic: false,
    orders: {
      getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      create: async (request, opts) => {
        s.events.push(`create ${request.ticker}`);
        s.onCreate?.();
        const may = opts?.mayStillSend?.();
        s.creates.push({ request, mayStillSend: may, options: opts });
        if (may === false) return { kind: 'refused', status: 0, code: 'withdrawn' };
        return s.queue.shift() ?? placed(`ORD${s.creates.length}`);
      },
      cancel: async (orderId, ticker, priority) => {
        s.cancels.push({ orderId, ticker, priority });
        return s.cancelQueue.shift() ?? { kind: 'canceled', reducedBy: 100 };
      },
      ...ordersOverrides,
    },
    stopping: { isStopping: () => s.stopping, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: {
      orderGroupId: () => s.group,
      onOrderRefused: (groupId, code) => {
        s.refusals.push({ groupId, code });
      },
    },
    ledger: {
      isReady: () => true,
      commitOrder: async (input): Promise<OrderCommitResult> => {
        s.events.push(`commit ${input.ticker}`);
        s.commits.push(input);
        return 'committed';
      },
      dayCost: async (date) => {
        s.dayCostDates.push(date);
        return s.base + s.commits.reduce((sum, c) => sum + c.maxCost + c.maxFee, 0);
      },
      latestLocalDate: async () => undefined,
      getOrder: async (key) => s.orders.get(key),
      openOrders: async () => [],
      ...ledgerOverrides,
    },
    steps: {
      record: (steps) => {
        s.steps.push([...steps]);
      },
    },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    // A live book of 1 cent bid and 3 cents ask, so INTENT (a bid of 1 cent) does not cross.
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 100, bestAsk: 300 }),
    market: async (ticker) => {
      s.events.push(`market ${ticker}`);
      s.markets.push(ticker);
      return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
    },
    feeOf: async () => ({ eventTicker: 'KXTEST', largestSince: () => parseExactDecimal('0.07')! }),
    portfolio: { positions: async () => ({ markets: [], events: [] }), userDataTimestamp: async () => NOW + 60_000 },
    account: () => 0,
    exchangeStatus: async () => ({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: async () => [{ exchangeIndex: null, enabled: false }],
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (line) => {
      s.logs.push(line);
    },
    now: () => NOW,
    localDate: () => DATE,
    newOrderKey: () => {
      s.keys += 1;
      return `key-${s.keys}`;
    },
    ...rest,
  };
  const gateway = createGateway(options);
  return { s, gateway };
}

/** A improvedbroccoli order as the store holds it, accepted by Kalshi. */
function held(over: Partial<CommittedOrder> = {}): CommittedOrder {
  return { orderKey: 'K1', source: 'improvedbroccoli', ticker: 'KXTEST-1', state: 'accepted', orderId: 'ORD1', ...over } as unknown as CommittedOrder;
}

describe('the create request', () => {
  it('carries the order as committed, post-only and good till cancelled, with the order group', async () => {
    const { s, gateway } = setup();
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(s.creates).toHaveLength(1);
    expect(s.creates[0]?.request).toEqual({
      ticker: 'KXTEST-1',
      bookSide: 'bid',
      yesPrice: 100,
      count: 100,
      timeInForce: 'good_till_canceled',
      postOnly: true,
      reduceOnly: false,
      cancelOrderOnPause: true,
      clientOrderId: 'key-1',
      subaccount: 0,
      orderGroupId: 'GRP1',
    });
    expect(s.commits[0]?.orderKey).toBe('key-1');
    expect(s.commits[0]?.source).toBe('improvedbroccoli');
    expect(s.commits[0]?.localDate).toBe(DATE);
  });

  it('commits before it sends', async () => {
    const { s, gateway } = setup();
    await gateway.place(INTENT);
    expect(s.events).toEqual(['market KXTEST-1', 'commit KXTEST-1', 'create KXTEST-1']);
  });

  it('sends a sell of no as the book side and yes price the order client takes', async () => {
    // a book of 74 cents bid and 76 ask, so the yes bid of 7500 does not cross
    const { s, gateway } = setup({ book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 7400, bestAsk: 7600 }) });
    await gateway.place({ ...INTENT, side: 'no', action: 'sell', price: 2500 });
    // selling no at 2500 is buying yes at 7500: a bid
    expect(s.creates[0]?.request.bookSide).toBe('bid');
    expect(s.creates[0]?.request.yesPrice).toBe(7500);
  });
});

describe('mayStillSend', () => {
  it('is true when nothing changed', async () => {
    const { s, gateway } = setup();
    await gateway.place(INTENT);
    expect(s.creates[0]?.mayStillSend).toBe(true);
  });

  it('is false when a press of the kill switch started after the commit, and the create is withdrawn', async () => {
    const { s, gateway } = setup();
    s.onCreate = () => {
      s.stopping = true;
    };
    const result = await gateway.place(INTENT);
    expect(s.commits).toHaveLength(1);
    expect(s.creates[0]?.mayStillSend).toBe(false);
    expect(result).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'withdrawn' });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'refused', atMs: NOW, code: 'withdrawn' }]]);
  });

  it.each([[undefined], [null], [1], ['false']])('is false when the stopping state answers %s after the commit (fail closed: only a plain false lets it go)', async (answer) => {
    const { s, gateway } = setup();
    s.onCreate = () => {
      (s as unknown as { stopping: unknown }).stopping = answer;
    };
    const result = await gateway.place(INTENT);
    expect(s.creates[0]?.mayStillSend).toBe(false);
    expect(result).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'withdrawn' });
  });

  it('is false when the order group changed after the commit', async () => {
    const { s, gateway } = setup();
    s.onCreate = () => {
      s.group = 'GRP2';
    };
    await gateway.place(INTENT);
    expect(s.creates[0]?.mayStillSend).toBe(false);
  });

  it('is false when the order group is gone after the commit', async () => {
    const { s, gateway } = setup();
    s.onCreate = () => {
      s.group = undefined;
    };
    await gateway.place(INTENT);
    expect(s.creates[0]?.mayStillSend).toBe(false);
  });

  it('is false when the trading account changed after the commit: nothing is sent and the order ends as not sent', async () => {
    let account: number = 3;
    const { s, gateway } = setup({ account: () => account });
    s.onCreate = () => {
      account = 4;
    };
    const result = await gateway.place(INTENT);
    expect(s.commits).toHaveLength(1);
    expect(s.commits[0]?.subaccount).toBe(3);
    expect(s.creates[0]?.request.subaccount).toBe(3);
    expect(s.creates[0]?.mayStillSend).toBe(false);
    expect(result).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'withdrawn' });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'refused', atMs: NOW, code: 'withdrawn' }]]);
  });

  it('is true when the trading account is a subaccount from before the commit through the send: the order goes with that subaccount', async () => {
    const { s, gateway } = setup({ account: () => 3 });
    const result = await gateway.place(INTENT);
    expect(s.commits[0]?.subaccount).toBe(3);
    expect(s.creates[0]?.request.subaccount).toBe(3);
    expect(s.creates[0]?.mayStillSend).toBe(true);
    expect(result).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
  });

  it.each([['undefined', (): unknown => undefined], ['a throw', (): unknown => { throw new Error('the keys are gone'); }], ['64', (): unknown => 64], ['the text "3"', (): unknown => '3']])(
    'is false when the trading account answers %s after the commit (fail closed)',
    async (_name, later) => {
      let answer: () => unknown = () => 3;
      const { s, gateway } = setup({ account: () => answer() as number });
      s.onCreate = () => {
        answer = later;
      };
      const result = await gateway.place(INTENT);
      expect(s.creates[0]?.mayStillSend).toBe(false);
      expect(result).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'withdrawn' });
    },
  );

  it('is false after stop()', async () => {
    const { s, gateway } = setup();
    s.onCreate = () => gateway.stop();
    await gateway.place(INTENT);
    expect(s.creates[0]?.mayStillSend).toBe(false);
  });

  it('is asked again each time: it follows the state at the moment of the question', async () => {
    const { s, gateway } = setup();
    await gateway.place(INTENT);
    const ask = s.creates[0]?.options?.mayStillSend;
    expect(ask?.()).toBe(true);
    s.group = 'GRP9';
    expect(ask?.()).toBe(false);
    s.group = 'GRP1';
    expect(ask?.()).toBe(true);
    s.stopping = true;
    expect(ask?.()).toBe(false);
    s.stopping = false;
    expect(ask?.()).toBe(true);
    gateway.stop();
    expect(ask?.()).toBe(false);
  });
});

describe('the outcomes of a send', () => {
  it('placed: the result, the accepted step with the order ID, a line', async () => {
    const { s, gateway } = setup();
    s.queue.push(placed('ORD-77'));
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD-77' });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'accepted', atMs: NOW, orderId: 'ORD-77' }]]);
    expect(s.logs).toContain('gateway: an order was placed');
    expect(s.refusals).toEqual([]);
  });

  it('refused by Kalshi (400 invalid_order): not-placed with its code, the refused step, a line', async () => {
    const { s, gateway } = setup();
    s.queue.push(refusedCreate(400, 'invalid_order'));
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'invalid_order' });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'refused', atMs: NOW, code: 'invalid_order' }]]);
    expect(s.logs).toContain('gateway: an order was not placed (invalid_order)');
    expect(s.refusals).toEqual([]);
  });

  it('a refusal that does not prove nothing was placed (409 order_already_exists): unknown with its code, the unknown step, its own line', async () => {
    const { s, gateway } = setup();
    s.queue.push(refusedCreate(409, 'order_already_exists'));
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'unknown', orderKey: 'key-1', code: 'order_already_exists' });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'unknown', atMs: NOW }]]);
    expect(s.logs).toContain("gateway: an order was refused in a way that doesn't prove nothing was placed (order_already_exists); its outcome is unknown and it is looked up before any resend");
    expect(s.logs).not.toContain('gateway: an order was not placed (order_already_exists)');
    expect(s.logs).not.toContain('gateway: an order was sent and its outcome is unknown; it is looked up before any resend');
  });

  it.each([
    [409, 'insufficient_shard_balance'],
    [409, 'some_unlisted_conflict'],
    [500, 'internal_error'],
    [503, 'service_unavailable'],
  ])('a refusal that is %s %s does not prove nothing was placed: unknown with its code, the unknown step, the order not resent', async (status, code) => {
    const { s, gateway } = setup();
    s.queue.push(refusedCreate(status, code));
    expect(await gateway.place(INTENT)).toEqual({ kind: 'unknown', orderKey: 'key-1', code });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'unknown', atMs: NOW }]]);
    await flush();
    expect(s.creates).toHaveLength(1);
  });

  it.each([
    [409, 'trading_is_paused'],
    [409, 'exchange_is_paused'],
    [401, 'authentication_error'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [429, 'too_many_requests'],
    [0, 'withdrawn'],
  ])('a refusal that is %s %s proves nothing was placed: not-placed with its code, the refused step', async (status, code) => {
    const { s, gateway } = setup();
    s.queue.push(refusedCreate(status, code));
    expect(await gateway.place(INTENT)).toEqual({ kind: 'not-placed', orderKey: 'key-1', code });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'refused', atMs: NOW, code }]]);
  });

  it('a group code in a refusal that proves nothing (409 does not, 400 does): the keeper is told either way, and the result follows the proof', async () => {
    const a = setup();
    a.s.queue.push(refusedCreate(409, 'order_group_not_found'));
    expect(await a.gateway.place(INTENT)).toEqual({ kind: 'unknown', orderKey: 'key-1', code: 'order_group_not_found' });
    expect(a.s.refusals).toEqual([{ groupId: 'GRP1', code: 'order_group_not_found' }]);
    expect(a.s.steps).toEqual([[{ orderKey: 'key-1', kind: 'unknown', atMs: NOW }]]);

    const b = setup();
    b.s.queue.push(refusedCreate(409, 'exceeded_order_group_contracts_limit'));
    expect(await b.gateway.place(INTENT)).toEqual({ kind: 'unknown', orderKey: 'key-1', code: 'exceeded_order_group_contracts_limit' });
    expect(b.s.refusals).toEqual([{ groupId: 'GRP1', code: 'exceeded_order_group_contracts_limit' }]);

    const c = setup();
    c.s.queue.push(refusedCreate(400, 'order_group_not_found'));
    expect(await c.gateway.place(INTENT)).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'order_group_not_found' });
    expect(c.s.refusals).toEqual([{ groupId: 'GRP1', code: 'order_group_not_found' }]);
  });

  it('a throw in the send after the create (the clock throws) is unknown with the order key, never refused', async () => {
    const s0: { created: boolean } = { created: false };
    const { s, gateway } = setup({
      orders: {
        create: async () => {
          s0.created = true;
          return placed('ORD-LATE');
        },
        cancel: async (): Promise<CancelOutcome> => ({ kind: 'unknown' }),
      },
      now: () => {
        if (s0.created) throw new Error('clock');
        return NOW;
      },
    });
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(s.commits).toHaveLength(1);
    expect(s.logs).toContain('gateway: an order was sent and its outcome is unknown; it is looked up before any resend');
    expect(s.logs).not.toContain('gateway: an order was refused (store-failed)');
    await flush();
    expect(s.commits).toHaveLength(1);
  });

  it('a throw in the send after a refused create is unknown too, with no step written', async () => {
    const s0: { created: boolean } = { created: false };
    const { s, gateway } = setup({
      orders: {
        create: async () => {
          s0.created = true;
          return refusedCreate(400, 'order_group_not_found');
        },
        cancel: async (): Promise<CancelOutcome> => ({ kind: 'unknown' }),
      },
      now: () => {
        if (s0.created) throw new Error('clock');
        return NOW;
      },
    });
    expect(await gateway.place(INTENT)).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(s.steps).toEqual([]);
  });

  it('a tracker that is not handed an empty batch: a cancel Kalshi did not confirm hands it cancel-asked only', async () => {
    const batches: OrderStepInput[][] = [];
    const { s, gateway } = setup({
      steps: {
        record: (steps) => {
          batches.push([...steps]);
        },
      },
    });
    s.orders.set('K1', held());
    s.cancelQueue.push({ kind: 'unknown' });
    expect(await gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
    expect(batches).toEqual([[{ orderKey: 'K1', kind: 'cancel-asked', atMs: NOW, orderId: 'ORD1' }]]);
    expect(batches.every((b) => b.length > 0)).toBe(true);
  });

  it('a local refusal (status 0, withdrawn): not-placed, the refused step', async () => {
    const { s, gateway } = setup();
    s.queue.push(refusedCreate(0, 'withdrawn'));
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'withdrawn' });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'refused', atMs: NOW, code: 'withdrawn' }]]);
  });

  it.each(['exceeded_order_group_contracts_limit', 'order_group_not_found', 'not_found'])('%s is told to the order group keeper with the group', async (code) => {
    const { s, gateway } = setup();
    s.queue.push(refusedCreate(400, code));
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'not-placed', orderKey: 'key-1', code });
    expect(s.refusals).toEqual([{ groupId: 'GRP1', code }]);
  });

  it('other codes are not told to the keeper', async () => {
    const { s, gateway } = setup();
    s.queue.push(refusedCreate(400, 'invalid_order'), refusedCreate(409, 'trading_is_paused'), refusedCreate(429, 'too_many_requests'));
    await gateway.place(INTENT);
    await gateway.place(INTENT_2);
    await gateway.place({ ...INTENT, ticker: 'KXTEST-3' });
    expect(s.refusals).toEqual([]);
  });

  it.each([
    [409, 'order_already_exists'],
    [400, 'order_something_else'],
    [500, 'order_group_something'],
  ])('a refusal that is %s %s starts with order_ but is not a group code: the keeper is not told', async (status, code) => {
    const { s, gateway } = setup();
    s.queue.push(refusedCreate(status, code));
    await gateway.place(INTENT);
    expect(s.refusals).toEqual([]);
  });

  it('unknown: the unknown result and step, a line, and the order is never sent again', async () => {
    const { s, gateway } = setup();
    s.queue.push({ kind: 'unknown' });
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'unknown', atMs: NOW }]]);
    expect(s.logs).toContain('gateway: an order was sent and its outcome is unknown; it is looked up before any resend');
    await flush();
    expect(s.creates).toHaveLength(1);
    expect(s.commits).toHaveLength(1);
  });

  it('a create that rejects is unknown', async () => {
    const orders = {
      create: async (): Promise<CreateOutcome> => {
        throw new Error('boom');
      },
      cancel: async (): Promise<CancelOutcome> => ({ kind: 'unknown' }),
    };
    const { s, gateway } = setup({ orders });
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'unknown', atMs: NOW }]]);
  });

  it('a create that throws at once is unknown', async () => {
    const orders = {
      create: (): Promise<CreateOutcome> => {
        throw new Error('boom');
      },
      cancel: async (): Promise<CancelOutcome> => ({ kind: 'unknown' }),
    };
    const { s, gateway } = setup({ orders });
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'unknown', atMs: NOW }]]);
  });

  it('a steps.record that throws harms nothing: the result stands and a line is written', async () => {
    const { s, gateway } = setup({
      steps: {
        record: () => {
          throw new Error('tracker down');
        },
      },
    });
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(s.logs).toContain('gateway: an order step could not be handed to the tracker');
    expect(s.logs).toContain('gateway: an order was placed');
  });

  it('an onOrderRefused that throws harms nothing: the result stands and a line is written', async () => {
    const { s, gateway } = setup({
      groups: {
        orderGroupId: () => 'GRP1',
        onOrderRefused: () => {
          throw new Error('keeper down');
        },
      },
    });
    s.queue.push(refusedCreate(404, 'order_group_not_found'));
    const result = await gateway.place(INTENT);
    expect(result).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'order_group_not_found' });
    expect(s.logs).toContain('gateway: the order group keeper could not be told of a refusal');
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'refused', atMs: NOW, code: 'order_group_not_found' }]]);
  });

  it('a log that throws harms nothing', async () => {
    const { gateway } = setup({
      log: () => {
        throw new Error('disk full');
      },
    });
    expect(await gateway.place(INTENT)).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
  });

  it('writes lines that name no ticker, price, ID or key', async () => {
    const { s, gateway } = setup();
    s.queue.push(placed('ORD-SECRET'), refusedCreate(400, 'invalid_order'), { kind: 'unknown' });
    await gateway.place(INTENT);
    await gateway.place(INTENT_2);
    await gateway.place({ ...INTENT, ticker: 'KXTEST-3' });
    for (const line of s.logs) {
      expect(line).not.toMatch(/KXTEST|ORD-SECRET|key-|GRP1/);
    }
  });
});

describe('place and cancel never reject', () => {
  it('place: stand-ins that throw at once give a result, not a rejection', async () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    const cases: Overrides[] = [
      { market: boom },
      { feeOf: boom },
      { ledger: { isReady: () => true, commitOrder: boom, dayCost: async () => 0, latestLocalDate: async () => undefined, getOrder: async () => undefined } },
      { ledger: { isReady: () => true, commitOrder: async () => 'committed', dayCost: boom, latestLocalDate: async () => undefined, getOrder: async () => undefined } },
      { stopping: { isStopping: boom, onChange: () => () => undefined } },
      { groups: { orderGroupId: boom, onOrderRefused: () => undefined } },
      { privateLive: boom },
      { ordersChecked: boom },
      { newOrderKey: boom },
      { now: boom },
    ];
    for (const over of cases) {
      const { gateway } = setup(over);
      const result = await gateway.place(INTENT);
      expect(['refused', 'placed', 'not-placed', 'unknown']).toContain(result.kind);
    }
  });

  it('place: junk is refused malformed, not thrown', async () => {
    const { gateway } = setup();
    for (const junk of [undefined, null, 5, 'x', [], {}]) {
      expect(await gateway.place(junk)).toEqual({ kind: 'refused', reason: 'malformed' });
    }
  });

  it('cancel: stand-ins that throw at once give a result, not a rejection', async () => {
    const { s, gateway } = setup({
      ledger: {
        isReady: () => true,
        commitOrder: async () => 'committed',
        dayCost: async () => 0,
        latestLocalDate: async () => undefined,
        getOrder: () => {
          throw new Error('boom');
        },
      },
    });
    expect(await gateway.cancel('K1')).toEqual({ kind: 'not-sent', reason: 'store-failed' });
    expect(s.cancels).toEqual([]);

    const orders = {
      create: async (): Promise<CreateOutcome> => ({ kind: 'unknown' }),
      cancel: (): Promise<CancelOutcome> => {
        throw new Error('boom');
      },
    };
    const two = setup({ orders });
    two.s.orders.set('K1', held());
    expect(await two.gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
  });

  it('cancel: a steps.record that throws harms nothing', async () => {
    const { s, gateway } = setup({
      steps: {
        record: () => {
          throw new Error('tracker down');
        },
      },
    });
    s.orders.set('K1', held());
    expect(await gateway.cancel('K1')).toEqual({ kind: 'canceled' });
    expect(s.cancels).toHaveLength(1);
  });
});

describe('the turn: one order at a time', () => {
  it('the second order checks (reads the market) only after the first committed', async () => {
    const gate = deferred();
    const { s, gateway } = setup({
      market: async (ticker) => {
        s.events.push(`market ${ticker}`);
        s.markets.push(ticker);
        if (ticker === 'KXTEST-1') await gate.promise;
        return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
      },
    });
    const first = gateway.place(INTENT);
    const second = gateway.place(INTENT_2);
    await flush();
    expect(s.markets).toEqual(['KXTEST-1']);
    expect(s.commits).toEqual([]);
    gate.resolve();
    expect(await first).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    expect(await second).toMatchObject({ kind: 'placed', orderKey: 'key-2' });
    const iFirstCommit = s.events.indexOf('commit KXTEST-1');
    const iSecondMarket = s.events.indexOf('market KXTEST-2');
    expect(iFirstCommit).toBeGreaterThanOrEqual(0);
    expect(iSecondMarket).toBeGreaterThan(iFirstCommit);
  });

  it('the second order does not start while the first is between its checks and its commit', async () => {
    const gate = deferred();
    const { s, gateway } = setup({
      ledger: {
        isReady: () => true,
        commitOrder: async (input) => {
          s.events.push(`commit ${input.ticker}`);
          s.commits.push(input);
          if (input.ticker === 'KXTEST-1') await gate.promise;
          return 'committed';
        },
        dayCost: async () => 0,
        latestLocalDate: async () => undefined,
        getOrder: async () => undefined,
      },
    });
    const first = gateway.place(INTENT);
    const second = gateway.place(INTENT_2);
    await flush();
    expect(s.markets).toEqual(['KXTEST-1']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(s.markets).toEqual(['KXTEST-1', 'KXTEST-2']);
  });

  it("the second order sees the first's cost: the day's cap counts a committed order", async () => {
    // Work out one order's maximum cost and fee from a first run.
    const probe = setup();
    await probe.gateway.place(INTENT);
    const one = (probe.s.commits[0]?.maxCost ?? 0) + (probe.s.commits[0]?.maxFee ?? 0);
    expect(one).toBeGreaterThan(0);

    const { s, gateway } = setup();
    s.base = DAILY_CAP - one - 1; // room for one order, not for two
    const [first, second] = await Promise.all([gateway.place(INTENT), gateway.place(INTENT_2)]);
    expect(first).toMatchObject({ kind: 'placed' });
    expect(second).toEqual({ kind: 'refused', reason: 'daily-cap' });
    expect(s.commits).toHaveLength(1);
    expect(s.creates).toHaveLength(1);
  });

  it('a refusal in the first does not block the second', async () => {
    const { s, gateway } = setup({
      market: async (ticker) => {
        s.markets.push(ticker);
        return { ticker, eventTicker: 'KXTEST', status: ticker === 'KXTEST-1' ? 'closed' : 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
      },
    });
    const [first, second] = await Promise.all([gateway.place(INTENT), gateway.place(INTENT_2)]);
    expect(first).toEqual({ kind: 'refused', reason: 'market-not-active' });
    expect(second).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    expect(s.commits.map((c) => c.ticker)).toEqual(['KXTEST-2']);
  });

  it('a throw in the first does not block the second', async () => {
    let calls = 0;
    const { s, gateway } = setup({
      stopping: {
        isStopping: () => {
          calls += 1;
          if (calls === 1) throw new Error('boom');
          return s.stopping;
        },
        onChange: () => () => undefined,
      },
    });
    const [first, second] = await Promise.all([gateway.place(INTENT), gateway.place(INTENT_2)]);
    expect(first).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(second).toMatchObject({ kind: 'placed' });
    expect(s.commits.map((c) => c.ticker)).toEqual(['KXTEST-2']);
  });

  it('a failed commit in the first does not block the second', async () => {
    let n = 0;
    const { s, gateway } = setup({
      ledger: {
        isReady: () => true,
        commitOrder: async (input) => {
          n += 1;
          if (n === 1) throw new Error('disk');
          s.commits.push(input);
          return 'committed';
        },
        dayCost: async () => 0,
        latestLocalDate: async () => undefined,
        getOrder: async () => undefined,
      },
    });
    const [first, second] = await Promise.all([gateway.place(INTENT), gateway.place(INTENT_2)]);
    expect(first).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(second).toMatchObject({ kind: 'placed' });
    expect(s.creates).toHaveLength(1);
  });

  it("the first's send does not hold the second's checks: a create that never answers does not stop the second committing", async () => {
    const orders = {
      create: (request: OrderRequest): Promise<CreateOutcome> => {
        s.events.push(`create ${request.ticker}`);
        return new Promise<CreateOutcome>(() => undefined);
      },
      cancel: async (): Promise<CancelOutcome> => ({ kind: 'unknown' }),
    };
    const { s, gateway } = setup({ orders });
    void gateway.place(INTENT);
    void gateway.place(INTENT_2);
    await flush();
    expect(s.commits.map((c) => c.ticker)).toEqual(['KXTEST-1', 'KXTEST-2']);
    expect(s.events).toEqual(['market KXTEST-1', 'commit KXTEST-1', 'create KXTEST-1', 'market KXTEST-2', 'commit KXTEST-2', 'create KXTEST-2']);
  });

  it('a create that never answers stays unanswered after every timer is fired: the send has no deadline', async () => {
    const ft = fakeTimers();
    const orders = {
      create: (request: OrderRequest): Promise<CreateOutcome> => {
        s.events.push(`create ${request.ticker}`);
        return new Promise<CreateOutcome>(() => undefined);
      },
      cancel: async (): Promise<CancelOutcome> => ({ kind: 'unknown' }),
    };
    const { s, gateway } = setup({ orders, setTimer: ft.setTimer, clearTimer: ft.clearTimer });
    let settled = false;
    void gateway.place(INTENT).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await flush();
    expect(s.events).toEqual(['market KXTEST-1', 'commit KXTEST-1', 'create KXTEST-1']);
    // fire every timer there is, again and again until none is waiting
    for (let round = 0; round < 5; round += 1) {
      for (const t of ft.waiting()) ft.fire(t);
      await flush();
    }
    expect(ft.waiting()).toEqual([]);
    expect(settled).toBe(false);
    expect(s.logs).toEqual([]);
    expect(s.steps).toEqual([]);
  });

  it("the first's sent order counts for the identical-order rule", async () => {
    const { s, gateway } = setup();
    const [first, second] = await Promise.all([gateway.place(INTENT), gateway.place(INTENT)]);
    expect(first).toMatchObject({ kind: 'placed' });
    expect(second).toEqual({ kind: 'refused', reason: 'identical' });
    expect(s.commits).toHaveLength(1);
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

describe('a commit that fails', () => {
  const ledgerWith = (commitOrder: GatewayOptions['ledger']['commitOrder'], getOrder: GatewayOptions['ledger']['getOrder']): Partial<GatewayLedger> => ({
    isReady: () => true,
    commitOrder,
    dayCost: async () => 0,
    latestLocalDate: async () => undefined,
    getOrder,
  });
  const throwing = async (): Promise<OrderCommitResult> => {
    throw new Error('call timed out');
  };
  const LANDED = 'gateway: a commit that failed had landed; the order is ended, never sent';
  const UNSETTLED = 'gateway: a commit that failed could not be looked up; the order is not sent, and is looked up later';

  it('that the store holds after all: looked up once by its key, ended refused with not-sent, nothing sent, the intent refused store-failed', async () => {
    const asked: string[] = [];
    const { s, gateway } = setup({
      ledger: ledgerWith(throwing, async (key) => {
        asked.push(key);
        return held({ orderKey: key, state: 'committed', orderId: undefined });
      }),
    });
    expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(asked).toEqual(['key-1']);
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'refused', atMs: NOW, code: 'not-sent' }]]);
    expect(s.creates).toEqual([]);
    expect(s.logs).toEqual([LANDED, 'gateway: an order was refused (store-failed)']);
  });

  it('that the store does not hold: nothing written, nothing sent, no extra line', async () => {
    const asked: string[] = [];
    const { s, gateway } = setup({
      ledger: ledgerWith(throwing, async (key) => {
        asked.push(key);
        return undefined;
      }),
    });
    expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(asked).toEqual(['key-1']);
    expect(s.steps).toEqual([]);
    expect(s.creates).toEqual([]);
    expect(s.logs).toEqual(['gateway: an order was refused (store-failed)']);
  });

  it('that the lookup rejects on: left to the later lookup, with its own line, nothing sent', async () => {
    const { s, gateway } = setup({
      ledger: ledgerWith(throwing, async () => {
        throw new Error('db');
      }),
    });
    expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(s.steps).toEqual([]);
    expect(s.creates).toEqual([]);
    expect(s.logs).toEqual([UNSETTLED, 'gateway: an order was refused (store-failed)']);
  });

  it('that the lookup throws on at once: the same', async () => {
    const { s, gateway } = setup({
      ledger: ledgerWith(throwing, () => {
        throw new Error('db');
      }),
    });
    expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(s.steps).toEqual([]);
    expect(s.logs).toEqual([UNSETTLED, 'gateway: an order was refused (store-failed)']);
  });

  it('that the lookup never answers to: the 5 s deadline fires, the same line, and the late answer is ignored', async () => {
    expect(COMMIT_LOOKUP_MS).toBe(5000);
    const ft = fakeTimers();
    const late = deferred<CommittedOrder | undefined>();
    const { s, gateway } = setup({
      setTimer: ft.setTimer,
      clearTimer: ft.clearTimer,
      ledger: ledgerWith(throwing, () => late.promise),
    });
    const result = gateway.place(INTENT);
    await flush();
    const waiting = ft.waiting();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.ms).toBe(COMMIT_LOOKUP_MS);
    expect(s.logs).toEqual([]);
    ft.fire(waiting[0]!);
    expect(await result).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(s.logs).toEqual([UNSETTLED, 'gateway: an order was refused (store-failed)']);
    // the lookup answers late, with the order held: nothing is written for it
    late.resolve(held({ orderKey: 'key-1', state: 'committed', orderId: undefined }));
    await flush();
    expect(s.steps).toEqual([]);
    expect(s.logs).toEqual([UNSETTLED, 'gateway: an order was refused (store-failed)']);
  });

  it('that the lookup answers first: the lookup\'s timer is cleared, not fired', async () => {
    const ft = fakeTimers();
    const { gateway } = setup({
      setTimer: ft.setTimer,
      clearTimer: ft.clearTimer,
      ledger: ledgerWith(throwing, async () => undefined),
    });
    await gateway.place(INTENT);
    expect(ft.timers.at(-1)?.ms).toBe(COMMIT_LOOKUP_MS);
    expect(ft.timers.every((t) => t.cleared && !t.fired)).toBe(true);
  });

  it('answered anything but committed (repeat): no lookup, nothing written, nothing sent', async () => {
    let asked = 0;
    const { s, gateway } = setup({
      ledger: ledgerWith(
        async () => 'repeat',
        async () => {
          asked += 1;
          return undefined;
        },
      ),
    });
    expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(asked).toBe(0);
    expect(s.steps).toEqual([]);
    expect(s.creates).toEqual([]);
  });

  it('never counts as a recent order: the same order can be tried again at once', async () => {
    let n = 0;
    const { s, gateway } = setup({
      ledger: ledgerWith(
        async (input) => {
          n += 1;
          if (n === 1) throw new Error('call timed out');
          s.commits.push(input);
          return 'committed';
        },
        async () => undefined,
      ),
    });
    expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(await gateway.place(INTENT)).toMatchObject({ kind: 'placed' });
  });
});

describe('cancel', () => {
  const notSent = (reason: string) => ({ kind: 'not-sent', reason });

  it('an unknown key is not sent: no-such-order', async () => {
    const { s, gateway } = setup();
    expect(await gateway.cancel('nope')).toEqual(notSent('no-such-order'));
    expect(s.cancels).toEqual([]);
    expect(s.steps).toEqual([]);
    expect(s.logs).toContain('gateway: a cancel was not sent (no-such-order)');
  });

  it('a key that is not a string is not sent: no-such-order, the store not asked', async () => {
    let asked = 0;
    const { s, gateway } = setup({
      ledger: {
        isReady: () => true,
        commitOrder: async () => 'committed',
        dayCost: async () => 0,
        latestLocalDate: async () => undefined,
        getOrder: async () => {
          asked += 1;
          return held();
        },
      },
    });
    expect(await gateway.cancel(5 as unknown as string)).toEqual(notSent('no-such-order'));
    expect(asked).toBe(0);
    expect(s.cancels).toEqual([]);
  });

  it("an order that is not improvedbroccoli's own is not sent: no-such-order", async () => {
    const { s, gateway } = setup();
    s.orders.set('K1', held({ source: 'kalshi' }));
    expect(await gateway.cancel('K1')).toEqual(notSent('no-such-order'));
    expect(s.cancels).toEqual([]);
    expect(s.steps).toEqual([]);
  });

  it.each(['refused', 'canceled', 'executed'] as const)('an order already %s is not sent: ended', async (state) => {
    const { s, gateway } = setup();
    s.orders.set('K1', held({ state }));
    expect(await gateway.cancel('K1')).toEqual(notSent('ended'));
    expect(s.cancels).toEqual([]);
    expect(s.steps).toEqual([]);
    expect(s.logs).toContain('gateway: a cancel was not sent (ended)');
  });

  it('an order with no Kalshi order ID is not sent: not-accepted', async () => {
    const { s, gateway } = setup();
    s.orders.set('K1', held({ state: 'committed', orderId: undefined }));
    expect(await gateway.cancel('K1')).toEqual(notSent('not-accepted'));
    expect(s.cancels).toEqual([]);
    expect(s.steps).toEqual([]);
    expect(s.logs).toContain('gateway: a cancel was not sent (not-accepted)');
  });

  it('a getOrder that rejects is not sent: store-failed', async () => {
    const { s, gateway } = setup({
      ledger: {
        isReady: () => true,
        commitOrder: async () => 'committed',
        dayCost: async () => 0,
        latestLocalDate: async () => undefined,
        getOrder: async () => {
          throw new Error('disk');
        },
      },
    });
    expect(await gateway.cancel('K1')).toEqual(notSent('store-failed'));
    expect(s.cancels).toEqual([]);
    expect(s.logs).toContain('gateway: a cancel was not sent (store-failed)');
  });

  it.each(['committed', 'accepted', 'unknown', 'cancel-asked'] as const)('an order in state %s with an order ID is cancelled', async (state) => {
    const { s, gateway } = setup();
    s.orders.set('K1', held({ state }));
    expect(await gateway.cancel('K1')).toEqual({ kind: 'canceled' });
    expect(s.cancels).toHaveLength(1);
  });

  it('a good one: cancel-asked first, then the cancel call, then canceled when Kalshi confirms', async () => {
    const events: string[] = [];
    const { s, gateway } = setup({
      steps: {
        record: (steps) => {
          events.push(`step ${steps.map((x) => x.kind).join(',')}`);
          s.steps.push([...steps]);
        },
      },
      orders: {
        create: async () => ({ kind: 'unknown' }),
        cancel: async (orderId, ticker, priority) => {
          events.push('cancel');
          s.cancels.push({ orderId, ticker, priority });
          return { kind: 'canceled', reducedBy: 100 };
        },
      },
    });
    s.orders.set('K1', held({ ticker: 'KXTEST-9', orderId: 'ORD-9' }));
    expect(await gateway.cancel('K1')).toEqual({ kind: 'canceled' });
    expect(events).toEqual(['step cancel-asked', 'cancel', 'step canceled']);
    expect(s.cancels).toEqual([{ orderId: 'ORD-9', ticker: 'KXTEST-9', priority: 'cancel' }]);
    expect(s.steps).toEqual([
      [{ orderKey: 'K1', kind: 'cancel-asked', atMs: NOW, orderId: 'ORD-9' }],
      [{ orderKey: 'K1', kind: 'canceled', atMs: NOW, count: 100, orderId: 'ORD-9' }],
    ]);
    expect(s.logs).toContain('gateway: an order was canceled');
  });

  it.each([
    ['not-found', { kind: 'not-found' } as CancelOutcome, 'not-found'],
    ['refused', { kind: 'refused', status: 400, code: 'invalid_order' } as unknown as CancelOutcome, 'invalid_order'],
    ['unknown', { kind: 'unknown' } as CancelOutcome, 'unknown'],
  ])('a cancel Kalshi answers %s is not confirmed: cancel-asked only, no canceled step', async (_name, outcome, shown) => {
    const { s, gateway } = setup();
    s.orders.set('K1', held());
    s.cancelQueue.push(outcome);
    expect(await gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
    expect(s.cancels).toHaveLength(1);
    // (the gateway hands the tracker an empty batch after a cancel short of confirmed: nothing written)
    expect(s.steps.flat()).toEqual([{ orderKey: 'K1', kind: 'cancel-asked', atMs: NOW, orderId: 'ORD1' }]);
    expect(s.logs).toContain(`gateway: a cancel was not confirmed (${shown})`);
  });

  it('a cancel that throws or rejects is not confirmed, with no canceled step', async () => {
    const orders = {
      create: async (): Promise<CreateOutcome> => ({ kind: 'unknown' }),
      cancel: async (): Promise<CancelOutcome> => {
        throw new Error('boom');
      },
    };
    const { s, gateway } = setup({ orders });
    s.orders.set('K1', held());
    expect(await gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
    expect(s.steps.flat()).toEqual([{ orderKey: 'K1', kind: 'cancel-asked', atMs: NOW, orderId: 'ORD1' }]);
  });

  it('a cancel call that rejects writes the not-confirmed (unknown) line and gives not-confirmed', async () => {
    const orders = {
      create: async (): Promise<CreateOutcome> => ({ kind: 'unknown' }),
      cancel: async (): Promise<CancelOutcome> => {
        throw new Error('boom');
      },
    };
    const { s, gateway } = setup({ orders });
    s.orders.set('K1', held());
    expect(await gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
    expect(s.logs).toContain('gateway: a cancel was not confirmed (unknown)');
    expect(s.logs).not.toContain('gateway: an order was canceled');
  });

  it('a clock that throws at the cancel-asked step gives not-confirmed and never rejects, with nothing sent', async () => {
    let armed = false;
    const { s, gateway } = setup({
      ledger: {
        isReady: () => true,
        commitOrder: async () => 'committed',
        dayCost: async () => 0,
        latestLocalDate: async () => undefined,
        getOrder: async () => {
          armed = true;
          return held();
        },
      },
      now: () => {
        if (armed) throw new Error('clock');
        return NOW;
      },
    });
    await expect(gateway.cancel('K1')).resolves.toEqual({ kind: 'not-confirmed' });
    expect(s.cancels).toEqual([]);
    expect(s.steps).toEqual([]);
  });

  it('is never refused by a press of the kill switch under way, an absent group or a down private feed (cancels always go through)', async () => {
    const { s, gateway } = setup({ privateLive: () => false });
    s.stopping = true;
    s.group = undefined;
    s.orders.set('K1', held());
    expect(await gateway.cancel('K1')).toEqual({ kind: 'canceled' });
  });

  it('cancels an order the gateway placed, by its key', async () => {
    const { s, gateway } = setup();
    const placedResult = await gateway.place(INTENT);
    expect(placedResult).toMatchObject({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    s.orders.set('key-1', held({ orderKey: 'key-1', ticker: 'KXTEST-1', orderId: 'ORD1' }));
    expect(await gateway.cancel('key-1')).toEqual({ kind: 'canceled' });
    expect(s.cancels).toEqual([{ orderId: 'ORD1', ticker: 'KXTEST-1', priority: 'cancel' }]);
  });
});

describe('cancel: the order ID and market of this run\'s send', () => {
  const unreadable = (): Partial<GatewayLedger> => ({
    isReady: () => true,
    commitOrder: async () => 'committed',
    dayCost: async () => 0,
    latestLocalDate: async () => undefined,
    getOrder: async () => {
      throw new Error('disk');
    },
  });

  it('the store holds the order with no order ID yet (its accepted step on the way): this run\'s send\'s order ID and market are used', async () => {
    const { s, gateway } = setup();
    s.queue.push(placed('ORD-SENT'));
    expect(await gateway.place(INTENT_2)).toMatchObject({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD-SENT' });
    s.orders.set('key-1', held({ orderKey: 'key-1', state: 'committed', orderId: undefined, ticker: undefined as never }));
    expect(await gateway.cancel('key-1')).toEqual({ kind: 'canceled' });
    expect(s.cancels).toEqual([{ orderId: 'ORD-SENT', ticker: 'KXTEST-2', priority: 'cancel' }]);
    expect(s.steps.at(-2)).toEqual([{ orderKey: 'key-1', kind: 'cancel-asked', atMs: NOW, orderId: 'ORD-SENT' }]);
    expect(s.steps.at(-1)).toEqual([{ orderKey: 'key-1', kind: 'canceled', atMs: NOW, count: 100, orderId: 'ORD-SENT' }]);
  });

  it('the store holds nothing for the key yet: this run\'s send is used', async () => {
    const { s, gateway } = setup();
    s.queue.push(placed('ORD-SENT'));
    await gateway.place(INTENT);
    expect(await gateway.cancel('key-1')).toEqual({ kind: 'canceled' });
    expect(s.cancels).toEqual([{ orderId: 'ORD-SENT', ticker: 'KXTEST-1', priority: 'cancel' }]);
  });

  it('the store cannot be read: this run\'s send is used', async () => {
    const { s, gateway } = setup({ ledger: unreadable() });
    s.queue.push(placed('ORD-SENT'));
    await gateway.place(INTENT);
    expect(await gateway.cancel('key-1')).toEqual({ kind: 'canceled' });
    expect(s.cancels).toEqual([{ orderId: 'ORD-SENT', ticker: 'KXTEST-1', priority: 'cancel' }]);
  });

  it('the store cannot be read and no send of this run knows the order: store-failed, nothing sent', async () => {
    const { s, gateway } = setup({ ledger: unreadable() });
    await gateway.place(INTENT);
    expect(await gateway.cancel('another-key')).toEqual({ kind: 'not-sent', reason: 'store-failed' });
    expect(s.cancels).toEqual([]);
  });

  it('the store\'s order ID and market win over this run\'s send\'s', async () => {
    const { s, gateway } = setup();
    s.queue.push(placed('ORD-SENT'));
    await gateway.place(INTENT);
    s.orders.set('key-1', held({ orderKey: 'key-1', orderId: 'ORD-STORE', ticker: 'KXTEST-STORE' }));
    expect(await gateway.cancel('key-1')).toEqual({ kind: 'canceled' });
    expect(s.cancels).toEqual([{ orderId: 'ORD-STORE', ticker: 'KXTEST-STORE', priority: 'cancel' }]);
  });

  it.each(['refused', 'canceled', 'executed'] as const)('an order the store holds as %s is not cancelled although this run\'s send placed it: ended', async (state) => {
    const { s, gateway } = setup();
    await gateway.place(INTENT);
    s.orders.set('key-1', held({ orderKey: 'key-1', state, orderId: undefined }));
    expect(await gateway.cancel('key-1')).toEqual({ kind: 'not-sent', reason: 'ended' });
    expect(s.cancels).toEqual([]);
  });

  it('an order the store holds as another source\'s is not cancelled although this run\'s send placed that key: no-such-order', async () => {
    const { s, gateway } = setup();
    await gateway.place(INTENT);
    s.orders.set('key-1', held({ orderKey: 'key-1', source: 'kalshi', orderId: undefined }));
    expect(await gateway.cancel('key-1')).toEqual({ kind: 'not-sent', reason: 'no-such-order' });
    expect(s.cancels).toEqual([]);
  });

  it('an order whose send was not placed (unknown) is not known to this run: no order ID, no cancel', async () => {
    const { s, gateway } = setup();
    s.queue.push({ kind: 'unknown' });
    await gateway.place(INTENT);
    s.orders.set('key-1', held({ orderKey: 'key-1', state: 'unknown', orderId: undefined }));
    expect(await gateway.cancel('key-1')).toEqual({ kind: 'not-sent', reason: 'not-accepted' });
    expect(s.cancels).toEqual([]);
  });
});

describe('stop()', () => {
  it('a later place is refused stopped, with no market read and no commit', async () => {
    const { s, gateway } = setup();
    gateway.stop();
    expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(s.markets).toEqual([]);
    expect(s.commits).toEqual([]);
    expect(s.creates).toEqual([]);
    expect(s.logs).toContain('gateway: an order was refused (stopped)');
  });

  it('a later place of junk is still refused malformed first', async () => {
    const { gateway } = setup();
    gateway.stop();
    expect(await gateway.place({})).toEqual({ kind: 'refused', reason: 'malformed' });
  });

  it('a place waiting its turn is refused stopped, and its checks never run', async () => {
    const gate = deferred();
    const { s, gateway } = setup({
      ledger: {
        isReady: () => true,
        commitOrder: async (input) => {
          s.events.push(`commit ${input.ticker}`);
          s.commits.push(input);
          await gate.promise;
          return 'committed';
        },
        dayCost: async () => 0,
        latestLocalDate: async () => undefined,
        getOrder: async () => undefined,
      },
    });
    const first = gateway.place(INTENT);
    const second = gateway.place(INTENT_2);
    await flush();
    expect(s.commits.map((c) => c.ticker)).toEqual(['KXTEST-1']);
    gateway.stop();
    gate.resolve();
    expect(await second).toEqual({ kind: 'refused', reason: 'stopped' });
    await first;
    expect(s.markets).toEqual(['KXTEST-1']);
    expect(s.commits.map((c) => c.ticker)).toEqual(['KXTEST-1']);
    // the first was already committing: its send is withdrawn by mayStillSend
    expect(s.creates.map((c) => c.mayStillSend)).toEqual([false]);
  });

  it('a place that has read the market but not yet committed is refused stopped before the commit', async () => {
    const gate = deferred();
    const { s, gateway } = setup({
      market: async (ticker) => {
        s.markets.push(ticker);
        await gate.promise;
        return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
      },
    });
    const first = gateway.place(INTENT);
    await flush();
    gateway.stop();
    gate.resolve();
    expect(await first).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(s.commits).toEqual([]);
    expect(s.creates).toEqual([]);
  });

  it('a later cancel is not sent: stopped', async () => {
    const { s, gateway } = setup();
    s.orders.set('K1', held());
    gateway.stop();
    expect(await gateway.cancel('K1')).toEqual({ kind: 'not-sent', reason: 'stopped' });
    expect(s.cancels).toEqual([]);
    expect(s.steps).toEqual([]);
    expect(s.logs).toContain('gateway: a cancel was not sent (stopped)');
  });

  it('stopping twice is harmless', async () => {
    const { gateway } = setup();
    gateway.stop();
    gateway.stop();
    expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'stopped' });
  });
});
