/**
 * The order gateway's trading lock (gateway.ts, check 3; step 9c-iii, KaDesk's decision 43 point 4): which answers count as locked (anything but a plain
 * false, and a throw), what it refuses and where in the checks, the look right before the commit, and the look when the create is signed.
 * Every other check passes here.
 */
import { describe, expect, it } from 'vitest';
import { parseExactDecimal } from '../kalshi/decimal';
import type { CancelOutcome, CreateOutcome, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult } from '../ledger/types';
import { createGateway, type GatewayLedger, type GatewayOptions } from './gateway';

const NOW = 1_700_000_000_000;
const DATE = '2026-11-18';
const intentOf = (n: number) => ({ ticker: `KXTEST-${n}`, side: 'yes', action: 'buy', price: 100, count: 100 }) as const;

const LOCKED_LINE = 'gateway: an order was refused (locked)';
const refusedLocked = { kind: 'refused', reason: 'locked' } as const;

const invalidOrder: CreateOutcome = { kind: 'refused', status: 400, code: 'invalid_order' as never };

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
    /** Every read other than the market's: the exchange status, the balance, the positions, the netting, the fee, the day's orders. */
    otherReads: 0,
    statusReads: 0,
    queue: [] as CreateOutcome[],
    cancelQueue: [] as CancelOutcome[],
    orders: new Map<string, CommittedOrder>(),
    latched: false,
    group: 'GRP1' as string | undefined,
    /** What the lock answers: anything, to test that only a plain false lets an order through. */
    locked: false as unknown,
    lockThrows: false,
    lockAsked: 0,
    /** The alarm's clock. */
    t: 0,
  };
  const { ledger: ledgerOverrides, orders: ordersOverrides, ...rest } = overrides;
  const options: GatewayOptions = {
    environment: 'production',
    productionOrdersOn: () => true,
    synthetic: false,
    orders: {
      getOrders: async () => {
        s.otherReads += 1;
        return { kind: 'ok', orders: [], cursor: '', skipped: 0 };
      },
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
    tradingLocked: () => {
      s.lockAsked += 1;
      if (s.lockThrows) throw new Error('lock');
      return s.locked as boolean;
    },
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
      openOrders: async () => {
        s.otherReads += 1;
        return [];
      },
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
    feeOf: async () => {
      s.otherReads += 1;
      return { eventTicker: 'KXTEST', largestSince: () => parseExactDecimal('0.07')! };
    },
    portfolio: {
      positions: async () => {
        s.otherReads += 1;
        return { markets: [], events: [] };
      },
      userDataTimestamp: async () => NOW + 60_000,
    },
    account: () => 0,
    exchangeStatus: async () => {
      s.statusReads += 1;
      s.otherReads += 1;
      return { exchangeActive: true, tradingActive: true, shards: [] };
    },
    netting: async () => {
      s.otherReads += 1;
      return [{ exchangeIndex: null, enabled: false }];
    },
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (line) => {
      s.logs.push(line);
    },
    now: () => NOW,
    alarmNow: () => s.t,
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

/** A improvedbroccoli order the store holds, accepted by Kalshi: `cancel('K1')` sends a cancel for it. */
const holdOrder = (s: Setup['s']): void => {
  s.orders.set('K1', { orderKey: 'K1', source: 'improvedbroccoli', ticker: 'KXTEST-1', state: 'accepted', orderId: 'ORD-K1' } as unknown as CommittedOrder);
};

/** Places `n` orders, each answered with an invalid_order refusal, at the clock times 1000, 2000, ...: 5 of them turn the error alarm on. */
async function failCreates(x: Setup, n: number): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    x.s.t = 1000 + i * 1000;
    x.s.queue.push(invalidOrder);
    await x.gateway.place(intentOf(i + 1));
  }
}

const lockedLines = (s: Setup['s']): number => s.logs.filter((l) => l === LOCKED_LINE).length;

describe('which answers count as locked', () => {
  it('a plain false places the order', async () => {
    const x = setup();
    x.s.locked = false;
    expect((await x.gateway.place(intentOf(1))).kind).toBe('placed');
    expect(x.s.commits).toHaveLength(1);
    expect(x.s.creates).toHaveLength(1);
    expect(lockedLines(x.s)).toBe(0);
  });

  it.each([
    ['true', true],
    ['undefined', undefined],
    ['null', null],
    ['0', 0],
    ["the text 'false'", 'false'],
    ['an empty object', {}],
  ])('%s refuses locked: nothing read, committed or created, and the line said', async (_name, value) => {
    const x = setup();
    x.s.locked = value;
    expect(await x.gateway.place(intentOf(1))).toEqual(refusedLocked);
    expect(x.s.markets).toEqual([]);
    expect(x.s.otherReads).toBe(0);
    expect(x.s.commits).toEqual([]);
    expect(x.s.creates).toEqual([]);
    expect(x.s.logs).toEqual([LOCKED_LINE]);
  });

  it('a lock that throws refuses locked, with nothing read, committed or created, and the line said', async () => {
    const x = setup();
    x.s.lockThrows = true;
    expect(await x.gateway.place(intentOf(1))).toEqual(refusedLocked);
    expect(x.s.markets).toEqual([]);
    expect(x.s.otherReads).toBe(0);
    expect(x.s.commits).toEqual([]);
    expect(x.s.creates).toEqual([]);
    expect(x.s.logs).toEqual([LOCKED_LINE]);
  });

  it('the lock is asked at each order, so unlocking lets the next one through and locking again refuses it', async () => {
    const x = setup();
    x.s.locked = true;
    expect(await x.gateway.place(intentOf(1))).toEqual(refusedLocked);
    x.s.locked = false;
    expect((await x.gateway.place(intentOf(2))).kind).toBe('placed');
    x.s.locked = true;
    expect(await x.gateway.place(intentOf(3))).toEqual(refusedLocked);
    expect(lockedLines(x.s)).toBe(2);
    expect(x.s.commits.map((c) => c.ticker)).toEqual(['KXTEST-2']);
    expect(x.s.creates).toHaveLength(1);
  });
});

describe('where the lock is in the checks', () => {
  it('a latched gateway says latched first', async () => {
    const x = setup();
    x.s.locked = true;
    x.s.latched = true;
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'latched' });
    expect(lockedLines(x.s)).toBe(0);
  });

  it('the error alarm comes before the lock: both set says error-alarm', async () => {
    const x = setup();
    await failCreates(x, 5);
    x.s.t = 6000;
    x.s.locked = true;
    expect(await x.gateway.place(intentOf(6))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(lockedLines(x.s)).toBe(0);
  });

  it('the lock comes before the order group: no group and the lock set says locked', async () => {
    const x = setup();
    x.s.group = undefined;
    x.s.locked = true;
    expect(await x.gateway.place(intentOf(1))).toEqual(refusedLocked);
  });

  it('the lock comes before any read: none is made', async () => {
    const x = setup();
    x.s.locked = true;
    await x.gateway.place(intentOf(1));
    expect(x.s.statusReads).toBe(0);
    expect(x.s.markets).toEqual([]);
    expect(x.s.otherReads).toBe(0);
  });

  it('a malformed intent is still refused malformed', async () => {
    const x = setup();
    x.s.locked = true;
    expect(await x.gateway.place({ ...intentOf(1), count: 0 })).toEqual({ kind: 'refused', reason: 'malformed' });
  });

  it('cancels still go while it is set, and it stays set', async () => {
    const x = setup();
    holdOrder(x.s);
    x.s.locked = true;
    expect(await x.gateway.cancel('K1')).toEqual({ kind: 'canceled' });
    expect(x.s.cancels).toEqual(['ORD-K1']);
    expect(await x.gateway.place(intentOf(1))).toEqual(refusedLocked);
  });

  it('cancels still go while the lock throws or is not told', async () => {
    const x = setup();
    holdOrder(x.s);
    x.s.lockThrows = true;
    expect(await x.gateway.cancel('K1')).toEqual({ kind: 'canceled' });
    x.s.lockThrows = false;
    x.s.locked = undefined;
    expect(await x.gateway.cancel('K1')).toEqual({ kind: 'canceled' });
    expect(x.s.cancels).toEqual(['ORD-K1', 'ORD-K1']);
  });
});

describe('the look right before the commit', () => {
  function gated() {
    const gate = deferred();
    const x = setup({
      market: async (ticker) => {
        x.s.markets.push(ticker);
        if (ticker === 'KXTEST-9') await gate.promise;
        return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
      },
    });
    return { x, gate };
  }

  it('the lock set while an order\'s reads are under way refuses that order, nothing committed or created', async () => {
    const { x, gate } = gated();
    const a = x.gateway.place(intentOf(9));
    await flush();
    // the order passed the first look and waits on its market read
    expect(x.s.markets).toContain('KXTEST-9');
    x.s.locked = true;
    gate.resolve();
    expect(await a).toEqual(refusedLocked);
    expect(x.s.commits).toEqual([]);
    expect(x.s.creates).toEqual([]);
    expect(x.s.logs).toContain(LOCKED_LINE);
  });

  it('a lock that starts to throw while the reads are under way refuses there', async () => {
    const { x, gate } = gated();
    const a = x.gateway.place(intentOf(9));
    await flush();
    expect(x.s.markets).toContain('KXTEST-9');
    x.s.lockThrows = true;
    gate.resolve();
    expect(await a).toEqual(refusedLocked);
    expect(x.s.commits).toEqual([]);
    expect(x.s.creates).toEqual([]);
  });

  it('the lock set and the gateway latched meanwhile is refused latched (the latch is looked at first)', async () => {
    const { x, gate } = gated();
    const a = x.gateway.place(intentOf(9));
    await flush();
    x.s.locked = true;
    x.s.latched = true;
    gate.resolve();
    expect(await a).toEqual({ kind: 'refused', reason: 'latched' });
    expect(x.s.commits).toEqual([]);
  });

  it('the lock set and the error alarm turned on meanwhile is refused error-alarm (the alarm is looked at first)', async () => {
    const { x, gate } = gated();
    await failCreates(x, 5); // failures at 1000 to 5000
    // at 61000 the oldest failure is exactly 60 s old: the alarm is off, so the order passes the first looks
    x.s.t = 61_000;
    const a = x.gateway.place(intentOf(9));
    await flush();
    expect(x.s.markets).toContain('KXTEST-9');
    x.s.locked = true;
    x.s.t = 60_500; // the oldest failure is 59.5 s old: the alarm is on
    gate.resolve();
    expect(await a).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.commits.map((c) => c.ticker)).not.toContain('KXTEST-9'); // the five failed orders were committed, this one was not
    expect(x.s.creates.map((c) => c.ticker)).not.toContain('KXTEST-9');
    expect(lockedLines(x.s)).toBe(0);
  });

  it('the lock set and the order group moved meanwhile is refused locked (the lock is looked at before the group)', async () => {
    const { x, gate } = gated();
    const a = x.gateway.place(intentOf(9));
    await flush();
    expect(x.s.markets).toContain('KXTEST-9');
    x.s.locked = true;
    x.s.group = 'GRP2';
    gate.resolve();
    expect(await a).toEqual(refusedLocked);
    expect(x.s.commits).toEqual([]);
    expect(x.s.creates).toEqual([]);
  });

  it('a lock set and cleared again while the reads are under way does not refuse the order (the look is at their end)', async () => {
    const { x, gate } = gated();
    const a = x.gateway.place(intentOf(9));
    await flush();
    x.s.locked = true;
    x.s.locked = false;
    gate.resolve();
    expect((await a).kind).toBe('placed');
    expect(x.s.commits.map((c) => c.ticker)).toEqual(['KXTEST-9']);
  });
});

describe('the look when the create is signed (mayStillSend)', () => {
  /** A create that asks `mayStillSend` the way the real order client does, after `before` runs; a withdrawn create is refused locally (status 0). */
  function realisticCreate(holder: { s?: Setup['s'] }, state: { asked: (boolean | undefined)[]; before?: () => void }): NonNullable<Overrides['orders']> {
    return {
      create: async (request, opts) => {
        state.before?.();
        const may = opts?.mayStillSend?.();
        state.asked.push(may);
        if (may === false) return { kind: 'refused', status: 0, code: 'withdrawn' as never };
        holder.s!.creates.push(request);
        return { kind: 'placed', orderId: `ORD${holder.s!.creates.length}`, fillCount: 0, remainingCount: 100, tsMs: 1 };
      },
    };
  }

  it('with the lock off, it allows the send', async () => {
    const state = { asked: [] as (boolean | undefined)[] };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder, state) });
    holder.s = x.s;
    expect((await x.gateway.place(intentOf(1))).kind).toBe('placed');
    expect(state.asked).toEqual([true]);
    expect(x.s.creates).toHaveLength(1);
  });

  it('a lock set between the commit and the signing withdraws the create: refused locally, withdrawn, nothing sent', async () => {
    const state = { asked: [] as (boolean | undefined)[], before: undefined as undefined | (() => void) };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder, state) });
    holder.s = x.s;
    state.before = () => {
      x.s.locked = true;
    };
    const result = await x.gateway.place(intentOf(9));
    expect(result).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(state.asked).toEqual([false]);
    expect(x.s.commits.map((c) => c.ticker)).toContain('KXTEST-9');
    expect(x.s.creates).toEqual([]);
    // and the lock still refuses the next order
    state.before = undefined;
    expect(await x.gateway.place(intentOf(10))).toEqual(refusedLocked);
  });

  it('a lock that starts to throw between the commit and the signing withdraws the create too', async () => {
    const state = { asked: [] as (boolean | undefined)[], before: undefined as undefined | (() => void) };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder, state) });
    holder.s = x.s;
    state.before = () => {
      x.s.lockThrows = true;
    };
    expect(await x.gateway.place(intentOf(9))).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(state.asked).toEqual([false]);
    expect(x.s.creates).toEqual([]);
  });

  it('a lock set to a value that is not a plain false between the commit and the signing withdraws the create', async () => {
    const state = { asked: [] as (boolean | undefined)[], before: undefined as undefined | (() => void) };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder, state) });
    holder.s = x.s;
    state.before = () => {
      x.s.locked = undefined;
    };
    expect(await x.gateway.place(intentOf(9))).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(state.asked).toEqual([false]);
    expect(x.s.creates).toEqual([]);
  });

  it('a withdrawn create does not count toward the error alarm', async () => {
    const state = { asked: [] as (boolean | undefined)[], before: undefined as undefined | (() => void) };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder, state) });
    holder.s = x.s;
    for (let i = 1; i <= 8; i += 1) {
      x.s.t = i * 1000;
      x.s.locked = false;
      state.before = () => {
        x.s.locked = true;
      };
      expect(await x.gateway.place(intentOf(i))).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    }
    x.s.locked = false;
    state.before = undefined;
    expect((await x.gateway.place(intentOf(20))).kind).toBe('placed');
    expect(x.s.logs.some((l) => l.startsWith('gateway: the error alarm is on'))).toBe(false);
  });
});
