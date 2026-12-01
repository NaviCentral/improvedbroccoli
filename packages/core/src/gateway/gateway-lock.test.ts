/**
 * The order gateway's trading lock (gateway.ts, check 3; step 9c-iii, KaDesk's decision 43 point 4; decision 43's 65a): which answers count as locked
 * (anything but a plain false, and a throw), what it refuses and where in the checks, the look right before the commit, and the look when the
 * create is signed. While it is set an immediate close goes through (a resend of a stored close included); a resting order, a take, a Close's
 * resting put-back and a move are refused. A press of the kill switch under way (stopping) refuses a close all the same. The error alarm lets an
 * immediate close through the same way (decision 47), and refuses the rest. Every other check passes here.
 */
import { describe, expect, it } from 'vitest';
import { parseExactDecimal } from '../kalshi/decimal';
import type { CancelOutcome, CreateOutcome, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult } from '../ledger/types';
import { createGateway, type GatewayLedger, type GatewayOptions } from './gateway';
import { LINE_MOVED, moveIntent, moveSetup } from './gateway-amend-test-support';
import { NOW as FULL_NOW, expectRefused, restingIntent, setup as fullSetup, type Overrides as FullOverrides } from './gateway-confirm-test-support';
import { createStoppingState } from './stopping-state';

const NOW = 1_700_000_000_000;
const DATE = '2026-11-18';
const intentOf = (n: number) => ({ ticker: `KXTEST-${n}`, side: 'yes', action: 'buy', price: 100, count: 100 }) as const;
/** An immediate close of 1 contract: sell YES at the best bid (1 cent) against a YES position of 2 contracts (`s.positions`). */
const closeOf = (n: number) => ({ ticker: `KXTEST-${n}`, side: 'yes', action: 'sell', price: 100, count: 100, close: true }) as const;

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
    /** The core's stopping state (a press of the kill switch under way, decision 43). */
    stopping: createStoppingState(false),
    /** The signed positions of the event's markets (0.01-contract units): flat unless a test holds one, for an immediate close. */
    positions: {} as Record<string, number>,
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
    stopping: s.stopping,
    tradingLocked: () => {
      s.lockAsked += 1;
      if (s.lockThrows) throw new Error('lock');
      return s.locked as boolean;
    },
    groups: { orderGroupId: () => s.group, onOrderRefused: () => undefined, isTripped: () => false },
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
        return { markets: Object.entries(s.positions).map(([ticker, position]) => ({ ticker, position })), events: [] } as never;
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
  it('a press of the kill switch under way says stopping first', async () => {
    const x = setup();
    x.s.locked = true;
    x.s.stopping.set(true);
    expect(await x.gateway.place(intentOf(1))).toEqual({ kind: 'refused', reason: 'stopping' });
    expect(lockedLines(x.s)).toBe(0);
  });

  it('a press under way refuses an immediate close too, locked or not: the lock lets a close through, a press does not', async () => {
    const x = setup();
    x.s.positions = { 'KXTEST-1': 200 };
    x.s.stopping.set(true);
    x.s.locked = true;
    expect(await x.gateway.place(closeOf(1))).toEqual({ kind: 'refused', reason: 'stopping' });
    x.s.locked = false;
    expect(await x.gateway.place(closeOf(1))).toEqual({ kind: 'refused', reason: 'stopping' });
    expect(x.s.commits).toEqual([]);
    expect(x.s.creates).toEqual([]);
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
  function gated(over: Overrides = {}) {
    const gate = deferred();
    const x = setup({
      ...over,
      market: async (ticker) => {
        x.s.markets.push(ticker);
        if (ticker === 'KXTEST-9') await gate.promise;
        return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
      },
    });
    return { x, gate };
  }

  it("the error alarm turning on during a close's reads does not refuse it at the commit; it refuses a resting order there", async () => {
    const alarm = { on: false };
    const { x, gate } = gated({ alarm: { on: () => alarm.on, note: () => undefined } });
    x.s.positions = { 'KXTEST-9': 200 };
    const a = x.gateway.place(closeOf(9));
    await flush();
    alarm.on = true;
    gate.resolve();
    expect(await a).toMatchObject({ kind: 'placed' });
    expect(x.s.creates).toHaveLength(1);
    alarm.on = false;
    x.s.positions = {};
    const g2 = gated({ alarm: { on: () => alarm.on, note: () => undefined } });
    const b = g2.x.gateway.place(intentOf(9));
    await flush();
    alarm.on = true;
    g2.gate.resolve();
    expect(await b).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(g2.x.s.creates).toEqual([]);
  });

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

  it('the lock set and a press of the kill switch begun meanwhile is refused stopping (stopping is looked at first)', async () => {
    const { x, gate } = gated();
    const a = x.gateway.place(intentOf(9));
    await flush();
    x.s.locked = true;
    x.s.stopping.set(true);
    gate.resolve();
    expect(await a).toEqual({ kind: 'refused', reason: 'stopping' });
    expect(x.s.commits).toEqual([]);
  });

  it('the lock set while an immediate close\'s reads are under way does not refuse it: it is committed and sent (65a)', async () => {
    const { x, gate } = gated();
    x.s.positions = { 'KXTEST-9': 200 };
    const a = x.gateway.place(closeOf(9));
    await flush();
    expect(x.s.markets).toContain('KXTEST-9');
    x.s.locked = true;
    gate.resolve();
    expect(await a).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    expect(x.s.commits.map((c) => [c.ticker, c.immediateClose])).toEqual([['KXTEST-9', true]]);
    expect(x.s.creates).toHaveLength(1);
    expect(lockedLines(x.s)).toBe(0);
  });

  it('a press begun while an immediate close\'s reads are under way refuses it stopping, nothing committed or created', async () => {
    const { x, gate } = gated();
    x.s.positions = { 'KXTEST-9': 200 };
    const a = x.gateway.place(closeOf(9));
    await flush();
    expect(x.s.markets).toContain('KXTEST-9');
    x.s.locked = true;
    x.s.stopping.set(true);
    gate.resolve();
    expect(await a).toEqual({ kind: 'refused', reason: 'stopping' });
    expect(x.s.commits).toEqual([]);
    expect(x.s.creates).toEqual([]);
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

  it('a lock set between the commit and the signing does not withdraw an immediate close (65a), but still withdraws a resting order', async () => {
    const state = { asked: [] as (boolean | undefined)[], before: undefined as undefined | (() => void) };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder, state) });
    holder.s = x.s;
    x.s.positions = { 'KXTEST-1': 200 };
    state.before = () => {
      x.s.locked = true;
    };
    expect(await x.gateway.place(closeOf(1))).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    expect(state.asked).toEqual([true]);
    expect(x.s.creates.map((r) => [r.ticker, r.reduceOnly, r.timeInForce])).toEqual([['KXTEST-1', true, 'immediate_or_cancel']]);
    // the same lock, set at the same moment, withdraws a resting order
    x.s.positions = {};
    x.s.locked = false;
    expect(await x.gateway.place(intentOf(9))).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(state.asked).toEqual([true, false]);
    expect(x.s.creates.map((r) => r.ticker)).toEqual(['KXTEST-1']);
  });

  it('a lock that throws, or answers anything but a plain false, at the signing does not withdraw an immediate close either', async () => {
    const turnOn: ((s: Setup['s']) => void)[] = [(s) => void (s.lockThrows = true), (s) => void (s.locked = undefined), (s) => void (s.locked = 'false')];
    for (const on of turnOn) {
      const state = { asked: [] as (boolean | undefined)[], before: undefined as undefined | (() => void) };
      const holder: { s?: Setup['s'] } = {};
      const x = setup({ orders: realisticCreate(holder, state) });
      holder.s = x.s;
      x.s.positions = { 'KXTEST-1': 200 };
      state.before = () => on(x.s);
      expect(await x.gateway.place(closeOf(1))).toMatchObject({ kind: 'placed' });
      expect(state.asked).toEqual([true]);
    }
  });

  // ---- the error alarm lets an immediate close through as the lock does (decision 47: a stuck perps close must not stop an event close)
  const alarmAt = (state: { on: boolean }): NonNullable<Overrides['alarm']> => ({ on: () => state.on, note: () => undefined });

  it('the error alarm on (decision 47): an immediate close is placed, a resting order and a take are refused error-alarm', async () => {
    const alarm = { on: true };
    const x = setup({ alarm: alarmAt(alarm) });
    x.s.positions = { 'KXTEST-1': 200 };
    expect(await x.gateway.place(closeOf(1))).toMatchObject({ kind: 'placed' });
    expect(x.s.creates.map((r) => [r.ticker, r.reduceOnly, r.timeInForce])).toEqual([['KXTEST-1', true, 'immediate_or_cancel']]);
    x.s.positions = {};
    expect(await x.gateway.place(intentOf(2))).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(await x.gateway.place({ ...intentOf(3), take: true } as never)).toEqual({ kind: 'refused', reason: 'error-alarm' });
    expect(x.s.creates).toHaveLength(1);
  });

  it('the error alarm turning on between the commit and the signing does not withdraw an immediate close, but withdraws a resting order', async () => {
    const alarm = { on: false };
    const state = { asked: [] as (boolean | undefined)[], before: undefined as undefined | (() => void) };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder, state), alarm: alarmAt(alarm) });
    holder.s = x.s;
    x.s.positions = { 'KXTEST-1': 200 };
    state.before = () => {
      alarm.on = true;
    };
    expect(await x.gateway.place(closeOf(1))).toMatchObject({ kind: 'placed' });
    expect(state.asked).toEqual([true]);
    alarm.on = false;
    x.s.positions = {};
    expect(await x.gateway.place(intentOf(9))).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(state.asked).toEqual([true, false]);
  });

  it('a press begun between the commit and the signing withdraws an immediate close, locked or not', async () => {
    const state = { asked: [] as (boolean | undefined)[], before: undefined as undefined | (() => void) };
    const holder: { s?: Setup['s'] } = {};
    const x = setup({ orders: realisticCreate(holder, state) });
    holder.s = x.s;
    x.s.positions = { 'KXTEST-1': 200 };
    state.before = () => {
      x.s.locked = true;
      x.s.stopping.set(true);
    };
    expect(await x.gateway.place(closeOf(1))).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(state.asked).toEqual([false]);
    expect(x.s.creates).toEqual([]);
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

describe('what the lock lets through: only an immediate close (decision 43\'s 65a)', () => {
  /** The shared gateway (gateway-confirm-test-support.ts) with the lock on `lock.on`, a book of 49 bid and 51 ask, and a YES position of 2 contracts. */
  function lockedSetup(over: FullOverrides = {}) {
    const lock = { on: true as unknown };
    const h = fullSetup({ tradingLocked: () => lock.on as boolean, ...over });
    h.s.positions = { 'KXTEST-1': 200 };
    h.s.bestBid = 4900;
    h.s.bestAsk = 5100;
    return { ...h, lock };
  }
  /** An immediate close of 1 contract: sell YES at the best bid of 49 cents. */
  const closeIntent = { ticker: 'KXTEST-1', side: 'yes', action: 'sell', price: 4900, count: 100, close: true };
  /** A take of 1 contract: buy YES at the best ask of 51 cents. */
  const takeIntent = { ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 5100, count: 100, take: true };
  /** A Close's resting put-back: a closing-only ask at 52 cents against the YES position, resting above the bid. */
  const putBackIntent = { ticker: 'KXTEST-1', side: 'yes', action: 'sell', price: 5200, count: 100, closingOnly: true };
  const LINE_CLOSE_PLACED = 'gateway: an immediate close was placed';
  const LINE_CLOSE_RESENT = 'gateway: an immediate close was resent and placed';

  it.each([
    ['true', () => true],
    ['undefined', () => undefined],
    ['a throw', () => {
      throw new Error('lock');
    }],
  ])('locked (%s), an immediate close is committed and sent as a close, and asked nothing of the lock', async (_name, answer) => {
    let asked = 0;
    const h = lockedSetup({
      tradingLocked: () => {
        asked += 1;
        return answer() as boolean;
      },
    });
    expect(await h.gateway.place(closeIntent)).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.commits[0]).toMatchObject({ ticker: 'KXTEST-1', bookSide: 'ask', yesPrice: 4900, count: 100, immediateClose: true });
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.creates[0]!.request).toMatchObject({ timeInForce: 'immediate_or_cancel', reduceOnly: true, postOnly: false });
    expect(h.s.creates[0]!.mayStillSend).toBe(true);
    expect(h.s.logs).toEqual([LINE_CLOSE_PLACED]);
    expect(asked).toBe(0);
  });

  it('locked, a resend of a stored close is sent: its checks, its commit again and its create all go', async () => {
    const h = lockedSetup();
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(closeIntent)).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(h.s.orders.get('key-1')).toMatchObject({ immediateClose: true, state: 'unknown' });
    // the lookup's next pass finds nothing on Kalshi, within the resend window, with the lock still set
    h.s.nowMs = FULL_NOW + 3_000;
    const timer = h.s.timers.find((t) => !t.cleared && !t.fired);
    expect(timer).toBeDefined();
    timer!.fired = true;
    timer!.fn();
    for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]!.request).toEqual(h.s.creates[0]!.request);
    expect(h.s.creates[1]!.mayStillSend).toBe(true);
    expect(h.s.commits).toHaveLength(2);
    expect(h.s.logs).toContain(LINE_CLOSE_RESENT);
    expect(h.s.logs.some((l) => l.includes('(locked)'))).toBe(false);
  });

  it('locked, a resting order is refused locked; unlocked, the same order goes', async () => {
    const h = lockedSetup();
    h.s.positions = {};
    await expectRefused(h, restingIntent(), 'locked');
    expect(h.s.bookCalls).toBe(0); // refused at check 3, before the live-feed guard's read (8)
    h.lock.on = false;
    expect(await h.gateway.place(restingIntent())).toMatchObject({ kind: 'placed' });
  });

  it('locked, a take is refused locked; unlocked, the same take goes', async () => {
    const h = lockedSetup();
    h.s.positions = {};
    await expectRefused(h, takeIntent, 'locked');
    expect(h.s.bookCalls).toBe(0); // refused at check 3, before the live-feed guard's read (8)
    h.lock.on = false;
    expect(await h.gateway.place(takeIntent)).toMatchObject({ kind: 'placed' });
  });

  it('locked, a Close\'s resting put-back (closing-only) is refused locked; unlocked, it goes', async () => {
    const h = lockedSetup();
    await expectRefused(h, putBackIntent, 'locked');
    expect(h.s.bookCalls).toBe(0); // refused at check 3, before the live-feed guard's read (8)
    h.lock.on = false;
    expect(await h.gateway.place(putBackIntent)).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]!.request).toMatchObject({ timeInForce: 'good_till_canceled', postOnly: true });
  });

  it('locked, a move is refused locked, with no read, row or amend; unlocked, the same move goes', async () => {
    const lock = { on: true as unknown };
    const h = moveSetup({ tradingLocked: () => lock.on as boolean });
    expect(await h.gateway.amend(moveIntent())).toEqual({ kind: 'refused', reason: 'locked' });
    expect(h.s.logs).toContain('gateway: a move was refused (locked)');
    expect(h.m.reads).toEqual([]);
    expect(h.m.rows).toEqual([]);
    expect(h.m.amends).toEqual([]);
    lock.on = false;
    expect(await h.gateway.amend(moveIntent())).toMatchObject({ kind: 'amended' });
    expect(h.s.logs).toContain(LINE_MOVED);
  });

  it('a lock set between a move\'s commit and its signing withdraws the amend (a move is never let through while locked)', async () => {
    const lock = { on: false as unknown };
    // the lock is set as the amended row is written, after the look right before the commit
    const h = moveSetup({
      tradingLocked: () => lock.on as boolean,
      ledger: {
        addOrderStep: async () => {
          lock.on = true;
          return 'added';
        },
      },
    });
    expect(await h.gateway.amend(moveIntent())).toMatchObject({ kind: 'not-amended', code: 'withdrawn' });
    expect(h.m.amends.map((a) => a.mayStillSend)).toEqual([false]);
  });

  it('the lock set during a resting order\'s reads refuses it at the commit; the same lock during a close\'s reads lets the close go', async () => {
    const lockNow = { on: false as unknown };
    const h = lockedSetup({
      tradingLocked: () => lockNow.on as boolean,
    });
    h.s.onBook = (n) => {
      if (n === 2) lockNow.on = true; // the book's second read (11), after check 3 and before the look right before the commit
    };
    h.s.positions = {};
    expect(await h.gateway.place(restingIntent())).toEqual({ kind: 'refused', reason: 'locked' });
    expect(h.s.commits).toEqual([]);
    expect(h.s.creates).toEqual([]);
    lockNow.on = false;
    h.s.bookCalls = 0;
    h.s.positions = { 'KXTEST-1': 200 };
    expect(await h.gateway.place(closeIntent)).toMatchObject({ kind: 'placed' });
    expect(lockNow.on).toBe(true);
    expect(h.s.commits.map((c) => c.immediateClose)).toEqual([true]);
    expect(h.s.creates).toHaveLength(1);
  });
});
