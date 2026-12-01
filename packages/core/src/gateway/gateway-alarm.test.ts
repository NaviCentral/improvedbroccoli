/**
 * The order gateway's error-rate alarm (gateway.ts, error-alarm.ts; step 9c-iii, KaDesk's decision 43 point 2): which failed requests turn it on, what it
 * refuses and where in the checks, when it goes off, and the look right before the commit. Every other check passes here.
 */
import { describe, expect, it } from 'vitest';
import { parseExactDecimal } from '../kalshi/decimal';
import type { CancelOutcome, CreateOutcome, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult } from '../ledger/types';
import { createSharedErrorAlarm, ErrorAlarm, SHARED_OFF_LINE, SHARED_ON_LINE } from './error-alarm';
import { createGateway, type GatewayLedger, type GatewayOptions } from './gateway';

const NOW = 1_700_000_000_000;
const DATE = '2026-11-18';
const intentOf = (n: number) => ({ ticker: `KXTEST-${n}`, side: 'yes', action: 'buy', price: 100, count: 100 }) as const;

const ON_LINE = 'gateway: the error alarm is on: 5 order requests failed within 60 s; new orders are refused until the rate falls';
const OFF_LINE = 'gateway: the error alarm is off';

const refusedCreate = (status: number, code: string): CreateOutcome => ({ kind: 'refused', status, code: code as never });
const refusedCancel = (status: number, code: string): CancelOutcome => ({ kind: 'refused', status, code: code as never });
const invalidOrder = refusedCreate(400, 'invalid_order');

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

type Overrides = Partial<Omit<GatewayOptions, 'ledger' | 'orders'>> & { ledger?: Partial<GatewayLedger>; orders?: Partial<GatewayOptions['orders']> };

function setup(overrides: Overrides = {}) {
  const s = {
    creates: [] as OrderRequest[],
    cancels: [] as string[],
    commits: [] as OrderCommitInput[],
    logs: [] as string[],
    markets: [] as string[],
    statusReads: 0,
    queue: [] as CreateOutcome[],
    cancelQueue: [] as CancelOutcome[],
    orders: new Map<string, CommittedOrder>(),
    stopping: false,
    group: 'GRP1' as string | undefined,
    /** The alarm's clock. */
    t: 0,
    clockThrows: false,
    /** Runs inside `create`, before it answers. */
    onCreate: undefined as undefined | (() => void),
  };
  const { ledger: ledgerOverrides, orders: ordersOverrides, ...rest } = overrides;
  const options: GatewayOptions = {
    environment: 'production',
    synthetic: false,
    orders: {
      getOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      create: async (request) => {
        s.creates.push(request);
        s.onCreate?.();
        return s.queue.shift() ?? { kind: 'placed', orderId: `ORD${s.creates.length}`, fillCount: 0, remainingCount: 100, tsMs: 1 };
      },
      cancel: async (orderId) => {
        s.cancels.push(orderId);
        return s.cancelQueue.shift() ?? { kind: 'canceled', reducedBy: 100 };
      },
      ...ordersOverrides,
    },
    stopping: { isStopping: () => s.stopping, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: { orderGroupId: () => s.group, onOrderRefused: () => undefined },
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
    market: async (ticker) => {
      s.markets.push(ticker);
      return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
    },
    feeOf: async () => ({ eventTicker: 'KXTEST', largestSince: () => parseExactDecimal('0.07')! }),
    portfolio: { positions: async () => ({ markets: [], events: [] }), userDataTimestamp: async () => NOW + 60_000 },
    account: () => 0,
    exchangeStatus: async () => {
      s.statusReads += 1;
      return { exchangeActive: true, tradingActive: true, shards: [] };
    },
    netting: async () => [{ exchangeIndex: null, enabled: false }],
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (line) => {
      s.logs.push(line);
    },
    now: () => NOW,
    alarmNow: () => {
      if (s.clockThrows) throw new Error('clock');
      return s.t;
    },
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

/** A improvedbroccoli order the store holds, accepted by Kalshi: `cancel('K1')` sends a cancel for it, again and again. */
const holdOrder = (s: Setup['s']): void => {
  s.orders.set('K1', { orderKey: 'K1', source: 'improvedbroccoli', ticker: 'KXTEST-1', state: 'accepted', orderId: 'ORD-K1' } as unknown as CommittedOrder);
};

/** Places `n` orders (tickers from `from`), each answered with `outcome`, at the clock times `1000, 2000, ...` from `start`. */
async function failCreates(x: Setup, n: number, outcome: CreateOutcome = invalidOrder, from = 1, start = 1000): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    x.s.t = start + i * 1000;
    x.s.queue.push(outcome);
    await x.gateway.place(intentOf(from + i));
  }
}

const onLines = (s: Setup['s']): number => s.logs.filter((l) => l.startsWith('gateway: the error alarm is on')).length;
const offLines = (s: Setup['s']): number => s.logs.filter((l) => l === OFF_LINE).length;

describe('what turns the alarm on', () => {
  it('5 creates Kalshi refused: the next place is refused error-alarm, nothing committed or created, the "on" line said once', async () => {
    const x = setup();
    await failCreates(x, 4);
    expect(onLines(x.s)).toBe(0);
    await failCreates(x, 1, invalidOrder, 5, 5000);
    expect(x.s.logs).toContain(ON_LINE);
    expect(onLines(x.s)).toBe(1);
    const commits = x.s.commits.length;
    const creates = x.s.creates.length;
    const markets = x.s.markets.length;
    x.s.t = 6000;
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(await x.gateway.place(intentOf(7))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.commits).toHaveLength(commits);
    expect(x.s.creates).toHaveLength(creates);
    expect(x.s.markets).toHaveLength(markets);
    expect(onLines(x.s)).toBe(1);
  });

  it('4 failed creates are not enough: the next order is placed', async () => {
    const x = setup();
    await failCreates(x, 4);
    x.s.t = 5000;
    expect((await x.gateway.place(intentOf(5))).kind).toBe('placed');
    expect(onLines(x.s)).toBe(0);
  });

  it('5 creates whose outcome is unknown turn it on', async () => {
    const x = setup();
    await failCreates(x, 5, { kind: 'unknown' });
    expect(onLines(x.s)).toBe(1);
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('5 creates that throw (an unknown outcome) turn it on', async () => {
    const x = setup({
      orders: {
        create: async () => {
          throw new Error('network');
        },
      },
    });
    for (let i = 1; i <= 5; i += 1) {
      x.s.t = i * 1000;
      expect((await x.gateway.place(intentOf(i))).kind).toBe('unknown');
    }
    expect(onLines(x.s)).toBe(1);
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('a refusal that proves nothing was placed (a post-only cross, 400) counts, and so does one that does not (409, 500)', async () => {
    const x = setup();
    await failCreates(x, 1, refusedCreate(400, 'post_only_cross'));
    await failCreates(x, 1, refusedCreate(409, 'order_already_exists'), 2, 2000);
    await failCreates(x, 1, refusedCreate(500, 'internal_error'), 3, 3000);
    await failCreates(x, 1, refusedCreate(429, 'too_many_requests'), 4, 4000);
    expect(onLines(x.s)).toBe(0);
    await failCreates(x, 1, refusedCreate(503, 'service_unavailable'), 5, 5000);
    expect(onLines(x.s)).toBe(1);
  });

  it('creates refused locally (status 0, withdrawn) do not count', async () => {
    const x = setup();
    await failCreates(x, 8, refusedCreate(0, 'withdrawn'));
    expect(onLines(x.s)).toBe(0);
    x.s.t = 10_000;
    expect((await x.gateway.place(intentOf(20))).kind).toBe('placed');
  });

  it('placed creates do not count', async () => {
    const x = setup();
    x.s.t = 1000;
    for (let i = 1; i <= 8; i += 1) expect((await x.gateway.place(intentOf(i))).kind).toBe('placed');
    expect(onLines(x.s)).toBe(0);
  });

  it('cancels answered not-found do not count', async () => {
    const x = setup();
    holdOrder(x.s);
    for (let i = 0; i < 8; i += 1) {
      x.s.t = 1000 + i;
      x.s.cancelQueue.push({ kind: 'not-found' });
      expect(await x.gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
    }
    expect(onLines(x.s)).toBe(0);
    expect((await x.gateway.place(intentOf(1))).kind).toBe('placed');
  });

  it('cancels refused locally (status 0) and canceled ones do not count', async () => {
    const x = setup();
    holdOrder(x.s);
    for (let i = 0; i < 4; i += 1) {
      x.s.cancelQueue.push(refusedCancel(0, 'withdrawn'));
      await x.gateway.cancel('K1');
      x.s.cancelQueue.push({ kind: 'canceled', reducedBy: 100 });
      await x.gateway.cancel('K1');
    }
    expect(onLines(x.s)).toBe(0);
    expect((await x.gateway.place(intentOf(1))).kind).toBe('placed');
  });

  it('5 cancels the order client refuses before sending (status 0, no-trading-key) do not count: the next order is placed, no "on" line', async () => {
    const x = setup();
    holdOrder(x.s);
    for (let i = 0; i < 5; i += 1) {
      x.s.t = 1000 + i;
      x.s.cancelQueue.push(refusedCancel(0, 'no-trading-key'));
      expect(await x.gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
    }
    expect(x.s.cancels).toHaveLength(5);
    expect(onLines(x.s)).toBe(0);
    x.s.t = 2000;
    expect((await x.gateway.place(intentOf(1))).kind).toBe('placed');
    expect(onLines(x.s)).toBe(0);
  });

  it('5 cancels refused by Kalshi turn it on', async () => {
    const x = setup();
    holdOrder(x.s);
    for (let i = 0; i < 5; i += 1) {
      x.s.t = 1000 + i;
      x.s.cancelQueue.push(refusedCancel(500, 'internal_error'));
      expect(await x.gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
    }
    expect(onLines(x.s)).toBe(1);
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('5 cancels whose outcome is unknown turn it on', async () => {
    const x = setup();
    holdOrder(x.s);
    for (let i = 0; i < 5; i += 1) {
      x.s.t = 1000 + i;
      x.s.cancelQueue.push({ kind: 'unknown' });
      await x.gateway.cancel('K1');
    }
    expect(onLines(x.s)).toBe(1);
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('creates and cancels count together: 3 failed creates and 2 failed cancels', async () => {
    const x = setup();
    holdOrder(x.s);
    await failCreates(x, 3);
    for (let i = 0; i < 2; i += 1) {
      x.s.t = 4000 + i;
      x.s.cancelQueue.push({ kind: 'unknown' });
      await x.gateway.cancel('K1');
    }
    expect(onLines(x.s)).toBe(1);
    expect(await x.gateway.place(intentOf(9))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('failures spread over more than 60 s do not turn it on', async () => {
    const x = setup();
    for (let i = 0; i < 8; i += 1) await failCreates(x, 1, invalidOrder, i + 1, 1000 + i * 20_000);
    expect(onLines(x.s)).toBe(0);
    x.s.t = 1000 + 8 * 20_000;
    expect((await x.gateway.place(intentOf(20))).kind).toBe('placed');
  });

  it('a refused order (the alarm, a check) is no failed request', async () => {
    const x = setup();
    x.s.group = undefined;
    for (let i = 0; i < 8; i += 1) expect(await x.gateway.place(intentOf(i + 1))).toEqual({ kind: 'refused', reason: 'no-order-group' });
    x.s.group = 'GRP1';
    expect(onLines(x.s)).toBe(0);
    expect((await x.gateway.place(intentOf(20))).kind).toBe('placed');
  });
});

describe('when the alarm goes off', () => {
  it('when the clock passes 60 s after the oldest of the 5: the next order is placed, and the "off" line is said once', async () => {
    const x = setup();
    // failures at 1000 .. 5000
    await failCreates(x, 5);
    expect(onLines(x.s)).toBe(1);
    x.s.t = 61_000 - 1;
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(offLines(x.s)).toBe(0);
    x.s.t = 61_000;
    const placed = await x.gateway.place(intentOf(7));
    expect(placed.kind).toBe('placed');
    expect(offLines(x.s)).toBe(1);
    x.s.t = 62_000;
    expect((await x.gateway.place(intentOf(8))).kind).toBe('placed');
    expect(offLines(x.s)).toBe(1);
    expect(x.s.logs.indexOf(OFF_LINE)).toBeGreaterThan(x.s.logs.indexOf(ON_LINE));
  });

  it('a cancel is not what finds it off: the next place does', async () => {
    const x = setup();
    holdOrder(x.s);
    await failCreates(x, 5);
    x.s.t = 100_000;
    expect(await x.gateway.cancel('K1')).toEqual({ kind: 'canceled' });
    expect(offLines(x.s)).toBe(0);
    expect((await x.gateway.place(intentOf(7))).kind).toBe('placed');
    expect(offLines(x.s)).toBe(1);
  });

  it('turns on again, with a second "on" line, when 5 fresh failures arrive after it went off', async () => {
    const x = setup();
    await failCreates(x, 5);
    x.s.t = 70_000;
    expect((await x.gateway.place(intentOf(6))).kind).toBe('placed');
    expect(offLines(x.s)).toBe(1);
    await failCreates(x, 5, invalidOrder, 10, 80_000);
    expect(onLines(x.s)).toBe(2);
    x.s.t = 85_000;
    expect(await x.gateway.place(intentOf(20))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('says the "on" line again when 5 fresh failures turn it on after the first 5 aged out unseen (no "off" line between)', async () => {
    const x = setup();
    holdOrder(x.s);
    await failCreates(x, 5);
    expect(onLines(x.s)).toBe(1);
    // nothing looks at the alarm (no place) while the first 5 age out: the fresh failures are cancels, which never look
    for (let i = 0; i < 5; i += 1) {
      x.s.t = 100_000 + i;
      x.s.cancelQueue.push(refusedCancel(500, 'internal_error'));
      expect(await x.gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
      expect(onLines(x.s)).toBe(i === 4 ? 2 : 1);
    }
    expect(offLines(x.s)).toBe(0);
    x.s.t = 100_010;
    expect(await x.gateway.place(intentOf(20))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(onLines(x.s)).toBe(2);
    expect(offLines(x.s)).toBe(0);
  });

  it('a failure while it is on does not repeat the "on" line and pushes the window by the oldest of the latest 5', async () => {
    const x = setup();
    holdOrder(x.s);
    await failCreates(x, 5);
    // a 6th failure at 30 s: the latest 5 are 2000..5000 and 30000, so it goes off at 62000
    x.s.t = 30_000;
    x.s.cancelQueue.push({ kind: 'unknown' });
    await x.gateway.cancel('K1');
    expect(onLines(x.s)).toBe(1);
    x.s.t = 62_000 - 1;
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    x.s.t = 62_000;
    expect((await x.gateway.place(intentOf(7))).kind).toBe('placed');
  });
});

describe('where the alarm is in the checks', () => {
  async function turnedOn(overrides: Overrides = {}): Promise<Setup> {
    const x = setup(overrides);
    await failCreates(x, 5);
    x.s.t = 6000;
    return x;
  }

  it('a gateway with a press of the kill switch under way says stopping first', async () => {
    const x = await turnedOn();
    x.s.stopping = true;
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'stopping' });
  });

  it('the alarm comes before the order group: no group and the alarm on says error-alarm', async () => {
    const x = await turnedOn();
    x.s.group = undefined;
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('the alarm comes before any read: none is made', async () => {
    const x = await turnedOn();
    const statusReads = x.s.statusReads;
    const markets = x.s.markets.length;
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.statusReads).toBe(statusReads);
    expect(x.s.markets).toHaveLength(markets);
  });

  it('a malformed intent is still refused malformed', async () => {
    const x = await turnedOn();
    expect(await x.gateway.place({ ...intentOf(6), count: 0 })).toEqual({ kind: 'refused', reason: 'malformed' });
  });

  it('cancels still go while it is on', async () => {
    const x = await turnedOn();
    holdOrder(x.s);
    expect(await x.gateway.cancel('K1')).toEqual({ kind: 'canceled' });
    expect(x.s.cancels).toEqual(['ORD-K1']);
    // and the alarm is still on
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });
});

describe('the look right before the commit', () => {
  it('the alarm turning on while an order\'s reads are under way (a cancel fails meanwhile) refuses that order, nothing committed', async () => {
    const gate = deferred();
    const x = setup({
      market: async (ticker) => {
        x.s.markets.push(ticker);
        if (ticker === 'KXTEST-9') await gate.promise;
        return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
      },
    });
    holdOrder(x.s);
    await failCreates(x, 4);
    expect(onLines(x.s)).toBe(0);
    const commits = x.s.commits.length;
    const creates = x.s.creates.length;

    x.s.t = 5000;
    const a = x.gateway.place(intentOf(9));
    await flush();
    // the order passed the first look (4 failures) and waits on its market read
    expect(x.s.markets).toContain('KXTEST-9');
    x.s.cancelQueue.push(refusedCancel(500, 'internal_error'));
    expect(await x.gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
    expect(onLines(x.s)).toBe(1);
    gate.resolve();
    expect(await a).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.commits).toHaveLength(commits);
    expect(x.s.creates).toHaveLength(creates);
    expect(x.s.commits.some((c) => c.ticker === 'KXTEST-9')).toBe(false);
  });

  it('the alarm turning on while an order\'s reads are under way (another order\'s send fails meanwhile) refuses that order, nothing committed', async () => {
    const gate = deferred();
    const send = deferred<CreateOutcome>();
    const x = setup({
      market: async (ticker) => {
        x.s.markets.push(ticker);
        if (ticker === 'KXTEST-9') await gate.promise;
        return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
      },
      orders: {
        create: async (request) => {
          x.s.creates.push(request);
          return request.ticker === 'KXTEST-8' ? send.promise : invalidOrder;
        },
      },
    });
    await failCreates(x, 4);
    expect(onLines(x.s)).toBe(0);

    x.s.t = 5000;
    // B passes its checks and commits; its create waits. A then waits on its market read.
    const b = x.gateway.place(intentOf(8));
    const a = x.gateway.place(intentOf(9));
    await flush();
    expect(x.s.commits.map((c) => c.ticker)).toEqual(['KXTEST-1', 'KXTEST-2', 'KXTEST-3', 'KXTEST-4', 'KXTEST-8']);
    expect(x.s.markets).toContain('KXTEST-9');
    // B's create fails: the 5th failure
    x.s.t = 6000;
    send.resolve(refusedCreate(500, 'internal_error'));
    expect((await b).kind).toBe('unknown');
    expect(onLines(x.s)).toBe(1);
    gate.resolve();
    expect(await a).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.commits.map((c) => c.ticker)).not.toContain('KXTEST-9');
    expect(x.s.creates.map((c) => c.ticker)).not.toContain('KXTEST-9');
  });

  it('a press of the kill switch starting while the reads are under way, with the alarm turning on too, is refused stopping (the stopping state is looked at first)', async () => {
    const gate = deferred();
    const x = setup({
      market: async (ticker) => {
        x.s.markets.push(ticker);
        if (ticker === 'KXTEST-9') await gate.promise;
        return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
      },
    });
    holdOrder(x.s);
    await failCreates(x, 4);
    const commits = x.s.commits.length;
    const creates = x.s.creates.length;

    x.s.t = 5000;
    const a = x.gateway.place(intentOf(9));
    await flush();
    expect(x.s.markets).toContain('KXTEST-9');
    // the 5th failure turns the alarm on, and a press of the kill switch starts, both while the order waits
    x.s.cancelQueue.push(refusedCancel(500, 'internal_error'));
    expect(await x.gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
    expect(onLines(x.s)).toBe(1);
    x.s.stopping = true;
    gate.resolve();
    expect(await a).toEqual({ kind: 'refused', reason: 'stopping' });
    expect(x.s.commits).toHaveLength(commits);
    expect(x.s.creates).toHaveLength(creates);
  });

  it('the alarm going off while the order\'s reads are under way does not refuse it (the look is at its end)', async () => {
    const gate = deferred();
    const x = setup({
      market: async (ticker) => {
        x.s.markets.push(ticker);
        if (ticker === 'KXTEST-9') await gate.promise;
        return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
      },
    });
    await failCreates(x, 4);
    x.s.t = 5000;
    const a = x.gateway.place(intentOf(9));
    await flush();
    // 4 failures only: it's off at both looks, whatever the clock does
    x.s.t = 500_000;
    gate.resolve();
    expect((await a).kind).toBe('placed');
  });
});

describe('the look when the create is signed (mayStillSend)', () => {
  /** A create that asks `mayStillSend` the way the real order client does, after `before` runs; a withdrawn create is refused locally (status 0). */
  function realisticCreate(x: { s: Setup['s'] }, state: { asked: (boolean | undefined)[]; before?: () => Promise<void> }): NonNullable<Overrides['orders']> {
    return {
      create: async (request, opts) => {
        await state.before?.();
        const may = opts?.mayStillSend?.();
        state.asked.push(may);
        if (may === false) return { kind: 'refused', status: 0, code: 'withdrawn' as never };
        x.s.creates.push(request);
        return x.s.queue.shift() ?? { kind: 'placed', orderId: `ORD${x.s.creates.length}`, fillCount: 0, remainingCount: 100, tsMs: 1 };
      },
    };
  }

  it('with the alarm off, it allows the send', async () => {
    const state = { asked: [] as (boolean | undefined)[] };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder as { s: Setup['s'] }, state) });
    holder.s = x.s;
    await failCreates(x, 4, invalidOrder);
    // the 4 failures above went through the same create: they were sent (4 failures, alarm still off)
    expect(state.asked).toEqual([true, true, true, true]);
    x.s.t = 5000;
    expect((await x.gateway.place(intentOf(5))).kind).toBe('placed');
    expect(state.asked).toEqual([true, true, true, true, true]);
    expect(x.s.creates).toHaveLength(5);
  });

  it('an alarm that turns on between the commit and the signing withdraws the create: refused locally, withdrawn, nothing sent', async () => {
    const state = { asked: [] as (boolean | undefined)[], before: undefined as undefined | (() => Promise<void>) };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder as { s: Setup['s'] }, state) });
    holder.s = x.s;
    holdOrder(x.s);
    await failCreates(x, 4, invalidOrder);
    expect(onLines(x.s)).toBe(0);
    state.asked.length = 0;
    const creates = x.s.creates.length;
    // a 5th failure (a cancel Kalshi refuses) lands after the order's commit and before its create asks mayStillSend
    state.before = async () => {
      x.s.cancelQueue.push(refusedCancel(500, 'internal_error'));
      await x.gateway.cancel('K1');
    };
    x.s.t = 5000;
    const result = await x.gateway.place(intentOf(9));
    expect(result).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(state.asked).toEqual([false]);
    expect(x.s.commits.map((c) => c.ticker)).toContain('KXTEST-9');
    expect(x.s.creates).toHaveLength(creates);
    expect(onLines(x.s)).toBe(1);
    // and the alarm stays on for the next order
    state.before = undefined;
    expect(await x.gateway.place(intentOf(10))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('a withdrawn create (status 0) is no failed request: it does not itself count toward the alarm', async () => {
    const state = { asked: [] as (boolean | undefined)[], before: undefined as undefined | (() => Promise<void>) };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder as { s: Setup['s'] }, state) });
    holder.s = x.s;
    x.s.stopping = false;
    state.before = async () => {
      x.s.stopping = true;
    };
    for (let i = 1; i <= 8; i += 1) {
      x.s.stopping = false;
      x.s.t = i * 1000;
      expect(await x.gateway.place(intentOf(i))).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    }
    expect(onLines(x.s)).toBe(0);
  });
});

describe('a clock that throws', () => {
  // ErrorAlarm.on() reads the clock only once it holds 5 failure times, so a throw counts as on only then; the tests that need the throw to
  // be read first hold 5 failures (at 1000..5000) and move the clock to 100 s, where they have aged out (off) unless the clock throws.
  /** A gateway holding 5 failures that have aged out by `s.t = 100_000`. */
  async function agedOut(overrides: Overrides = {}): Promise<Setup> {
    const x = setup(overrides);
    await failCreates(x, 5);
    x.s.t = 100_000;
    return x;
  }

  it('with 5 failure times held, counts as on: the order is refused error-alarm, nothing committed or created, then the clock comes back', async () => {
    const x = await agedOut();
    const commits = x.s.commits.length;
    const creates = x.s.creates.length;
    const markets = x.s.markets.length;
    x.s.clockThrows = true;
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.commits).toHaveLength(commits);
    expect(x.s.creates).toHaveLength(creates);
    expect(x.s.markets).toHaveLength(markets);
    expect(offLines(x.s)).toBe(0);
    x.s.clockThrows = false;
    expect((await x.gateway.place(intentOf(7))).kind).toBe('placed');
    expect(offLines(x.s)).toBe(1);
  });

  // A clock that throws with no failures held: the alarm reads its clock first, whatever it holds, so the throw counts as on (fail closed).
  it('a clock that throws from the start counts as on (no failures held)', async () => {
    const x = setup();
    x.s.clockThrows = true;
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('a clock that throws only at the right-before-commit look refuses there', async () => {
    const gate = deferred();
    const hold = { on: false, reached: false };
    const x = await agedOut({
      market: async (ticker) => {
        if (hold.on) {
          hold.reached = true;
          await gate.promise;
        }
        return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
      },
    });
    const commits = x.s.commits.length;
    const creates = x.s.creates.length;
    hold.on = true;
    const a = x.gateway.place(intentOf(6));
    await flush();
    // it passed the first look (the failures aged out), and waits on its market read
    expect(hold.reached).toBe(true);
    x.s.clockThrows = true;
    gate.resolve();
    expect(await a).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.commits).toHaveLength(commits);
    expect(x.s.creates).toHaveLength(creates);
  });

  it('a throw while noting a failed create does not break the send\'s result', async () => {
    const x = await agedOut();
    x.s.onCreate = () => {
      x.s.clockThrows = true;
    };
    x.s.queue.push(invalidOrder);
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'not-placed', orderKey: 'key-6', code: 'invalid_order' });
    expect(x.s.commits.map((c) => c.ticker)).toContain('KXTEST-6');
    // the next look at the alarm finds a clock that throws: refused
    expect(await x.gateway.place(intentOf(7))).toEqual({ kind: 'refused', reason: 'error-alarm' });
  });

  it('a throw while noting a failed unknown create keeps the unknown result', async () => {
    const x = await agedOut();
    x.s.onCreate = () => {
      x.s.clockThrows = true;
    };
    x.s.queue.push({ kind: 'unknown' });
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'unknown', orderKey: 'key-6' });
  });

  it('a throw while noting with no failures held loses nothing visible: the send\'s result stands', async () => {
    const x = setup();
    x.s.onCreate = () => {
      x.s.clockThrows = true;
    };
    x.s.queue.push(invalidOrder);
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'invalid_order' });
    expect(onLines(x.s)).toBe(0);
  });

  it('a throw while noting a failed cancel does not break the cancel\'s result', async () => {
    const x = setup();
    holdOrder(x.s);
    x.s.clockThrows = true;
    x.s.cancelQueue.push(refusedCancel(500, 'internal_error'));
    expect(await x.gateway.cancel('K1')).toEqual({ kind: 'not-confirmed' });
    expect(x.s.cancels).toEqual(['ORD-K1']);
    x.s.cancelQueue.push({ kind: 'canceled', reducedBy: 100 });
    expect(await x.gateway.cancel('K1')).toEqual({ kind: 'canceled' });
  });
});

describe('an alarm shared with the perps gateway (decision 44, 82a; decision 46)', () => {
  const sharedOf = (clock: { t: number }) => {
    const lines: string[] = [];
    return { lines, alarm: createSharedErrorAlarm({ now: () => clock.t, log: (l) => void lines.push(l) }) };
  };

  it("the gateway's failures go to the alarm given, which says its on line once; the gateway says none of its own", async () => {
    const clock = { t: 0 };
    const shared = sharedOf(clock);
    const x = setup({ alarm: shared.alarm });
    for (let i = 1; i <= 5; i += 1) {
      clock.t = i * 1000;
      x.s.queue.push(invalidOrder);
      await x.gateway.place(intentOf(i));
    }
    expect(shared.alarm.on()).toBe(true);
    expect(shared.lines).toEqual([SHARED_ON_LINE]);
    expect(x.s.logs.filter((l) => l === ON_LINE || l === OFF_LINE)).toEqual([]);
  });

  it("failures the perps side noted refuse the event gateway's next order, and its look then finds it off once: the shared lines, once each", async () => {
    const clock = { t: 0 };
    const shared = sharedOf(clock);
    for (let i = 1; i <= 5; i += 1) {
      clock.t = i * 1000;
      shared.alarm.note();
    }
    expect(shared.lines).toEqual([SHARED_ON_LINE]);
    const x = setup({ alarm: shared.alarm });
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.creates).toEqual([]);
    expect(x.s.commits).toEqual([]);
    clock.t = 1000 + 60_000;
    const placed = await x.gateway.place(intentOf(2));
    expect(placed).not.toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.creates).toHaveLength(1);
    expect(shared.lines).toEqual([SHARED_ON_LINE, SHARED_OFF_LINE]);
    expect(x.s.logs.filter((l) => l === ON_LINE || l === OFF_LINE)).toEqual([]);
  });

  it.each([
    {
      name: 'throws',
      on: (): boolean => {
        throw new Error('alarm');
      },
    },
    { name: 'gives undefined', on: (): boolean => undefined as unknown as boolean },
    { name: 'gives a truthy non-boolean', on: (): boolean => 1 as unknown as boolean },
  ])('an alarm given whose on() $name counts as on: the order is refused, nothing created', async ({ on }) => {
    const x = setup({ alarm: { on, note: () => undefined } });
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.creates).toEqual([]);
  });

  it("an alarm given is the gateway's only one: its own clock (alarmNow) is never asked for the alarm", async () => {
    let asked = 0;
    const shared = new ErrorAlarm(() => 0);
    const x = setup({
      alarm: shared,
      alarmNow: () => {
        asked += 1;
        return 0;
      },
    });
    for (let i = 1; i <= 5; i += 1) {
      x.s.queue.push(invalidOrder);
      await x.gateway.place(intentOf(i));
    }
    expect(shared.on()).toBe(true);
    const before = asked;
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(asked).toBe(before);
  });
});
