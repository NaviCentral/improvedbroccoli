/**
 * The gateway's immediate close (step 9e-i, KaDesk's decision 46; KaDesk's decision 12 point 2; docs/order-entry.md, "Immediate closes at the gateway"),
 * which needs no extra press (fluffyfiesta's decision 15, cut 1: one press of Close sends it). What the close sends, each new refusal and where it falls in the
 * working order, what a close is exempt from, the malformed flags, and the resend of a stored immediate close. The keeper's `isTripped` is
 * tested in group-keeper.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, KalshiOrder, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from '../ledger/types';
import { createGateway, DAILY_CAP, type GatewayLedger, type GatewayOptions, type GatewayRefusal } from './gateway';

const NOW = 1_800_000_000_000;
const DATE = '2026-11-18';
const MULTIPLIER: ExactDecimal = (() => {
  const m = parseExactDecimal('0.07');
  if (m === null) throw new Error('test setup: the multiplier did not parse');
  return m;
})();

const placedOutcome = (orderId: string): CreateOutcome => ({ kind: 'placed', orderId, fillCount: 100, remainingCount: 0, tsMs: NOW });
const refusedCreate = (status: number, code: string): CreateOutcome => ({ kind: 'refused', status, code: code as never });

/** A close of 1 contract: sell YES (an ask on the YES book) at 49 cents, against a book of 49 bid and 51 ask. */
const closeIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticker: 'KXTEST-1',
  side: 'yes',
  action: 'sell',
  price: 4900,
  count: 100,
  close: true,
  ...over,
});
/** A resting order: buy YES at 49 cents (a bid), below the ask of 51. */
const restingIntent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticker: 'KXTEST-1',
  side: 'yes',
  action: 'buy',
  price: 4900,
  count: 100,
  ...over,
});

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;
const LINE_CLOSE_PLACED = 'gateway: an immediate close was placed';
const LINE_CLOSE_RESENT = 'gateway: an immediate close was resent and placed';

const rest = (orderId: string, ticker: string, bookSide: 'bid' | 'ask', remainingCount = 100): KalshiOrder => ({
  orderId,
  clientOrderId: '',
  ticker,
  bookSide,
  status: 'resting',
  yesPrice: 100,
  fillCount: 0,
  remainingCount,
  initialCount: remainingCount,
});

const OPEN_STATES = ['committed', 'unknown', 'accepted', 'cancel-asked'];

type Overrides = Partial<Omit<GatewayOptions, 'ledger'>> & { ledger?: Partial<GatewayLedger> };

function setup(overrides: Overrides = {}) {
  const s = {
    nowMs: NOW,
    keys: 0,
    /** The signed positions of the event's markets (0.01-contract units). */
    positions: { 'KXTEST-1': 200 } as Record<string, number>,
    /** Kalshi's resting orders of the account. */
    resting: [] as KalshiOrder[],
    bestBid: 4900 as number | null,
    bestAsk: 5100 as number | null,
    lastPrice: undefined as number | undefined,
    group: 'GRP1' as string | undefined,
    /** What the keeper's `isTripped` answers. */
    tripped: false as unknown,
    trippedCalls: 0,
    /** Runs inside the commit, after the checks' last look. */
    onCommit: undefined as undefined | (() => void),
    /** Runs inside the book's read; `n` is its call number (1: the live-feed guard at 8, 2: the slippage limit's at 11). */
    onBook: undefined as undefined | ((n: number) => void),
    bookCalls: 0,
    creates: [] as { request: OrderRequest; mayStillSend: boolean | undefined }[],
    queue: [] as CreateOutcome[],
    commits: [] as OrderCommitInput[],
    steps: [] as OrderStepInput[][],
    logs: [] as string[],
    marketCalls: [] as string[],
    dayCostCalls: [] as string[],
    latestDateCalls: 0,
    dayCost: 0,
    groupRefusals: [] as [string, string][],
    orders: new Map<string, CommittedOrder>(),
    timers: [] as { fn: () => void; ms: number; cleared: boolean; fired: boolean }[],
  };
  const { ledger: ledgerOverrides, ...rest0 } = overrides;
  const options: GatewayOptions = {
    environment: 'production',
    synthetic: false,
    orders: {
      getOrders: async (q) => {
        if (q.status === 'resting') {
          const orders = s.resting.filter((k) => q.eventTicker === undefined || k.ticker.split('-')[0] === q.eventTicker);
          return { kind: 'ok', orders, cursor: '', skipped: 0 };
        }
        return { kind: 'ok', orders: [], cursor: '', skipped: 0 };
      },
      getHistoricalOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      historicalCutoff: async () => ({ kind: 'ok', ordersUpdatedMs: 0 }),
      create: async (request, opts) => {
        const may = opts?.mayStillSend?.();
        s.creates.push({ request, mayStillSend: may });
        if (may === false) return { kind: 'refused', status: 0, code: 'withdrawn' };
        return s.queue.shift() ?? placedOutcome(`ORD${s.creates.length}`);
      },
      cancel: async () => ({ kind: 'unknown' }),
    },
    stopping: { isStopping: () => false, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: {
      orderGroupId: () => s.group,
      onOrderRefused: (g, c) => void s.groupRefusals.push([g, c]),
      isTripped: () => {
        s.trippedCalls += 1;
        return s.tripped as boolean;
      },
    },
    ledger: {
      isReady: () => true,
      commitOrder: async (input): Promise<OrderCommitResult> => {
        s.commits.push(input);
        s.onCommit?.();
        const kept = s.orders.get(input.orderKey);
        if (kept === undefined) {
          s.orders.set(input.orderKey, { ...input, committedAtMs: input.atMs, state: 'committed', stateAtMs: input.atMs, countedCost: input.maxCost, countedFee: input.maxFee, largestPaid: input.yesPrice, largestCount: input.count });
          return 'committed';
        }
        if (kept.state !== 'committed' && kept.state !== 'unknown') throw new Error('the order is not awaiting a resend');
        return 'repeat';
      },
      dayCost: async (d) => {
        s.dayCostCalls.push(d);
        return s.dayCost;
      },
      latestLocalDate: async () => {
        s.latestDateCalls += 1;
        return undefined;
      },
      getOrder: async (key) => s.orders.get(key),
      openOrders: async () => [...s.orders.values()].filter((c) => OPEN_STATES.includes(c.state)),
      ...ledgerOverrides,
    },
    steps: {
      record: (steps) => {
        s.steps.push([...steps]);
        for (const st of steps) {
          const cur = s.orders.get(st.orderKey);
          if (cur !== undefined) s.orders.set(st.orderKey, { ...cur, state: st.kind as CommittedOrder['state'], stateAtMs: st.atMs });
        }
      },
      holds: () => false,
    },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    book: () => {
      s.bookCalls += 1;
      s.onBook?.(s.bookCalls);
      return { feedLive: true, silentMs: 0, reliable: true, bestBid: s.bestBid, bestAsk: s.bestAsk };
    },
    market: async (ticker) => {
      s.marketCalls.push(ticker);
      return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }], lastPrice: s.lastPrice } as unknown as Market;
    },
    feeOf: async () => ({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER }),
    portfolio: {
      positions: async () => ({ markets: Object.entries(s.positions).map(([ticker, position]) => ({ ticker, position })), events: [] }) as never,
      userDataTimestamp: async () => NOW + 200_000,
    },
    account: () => 0,
    exchangeStatus: async () => ({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: async () => [{ exchangeIndex: null, enabled: false }],
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (line) => void s.logs.push(line),
    now: () => s.nowMs,
    localDate: () => DATE,
    newOrderKey: () => {
      s.keys += 1;
      return `key-${s.keys}`;
    },
    lookupTimers: {
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false, fired: false };
        s.timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        (t as { cleared: boolean }).cleared = true;
      },
    },
    ...rest0,
  };
  return { s, gateway: createGateway(options) };
}

type Harness = ReturnType<typeof setup>;

/** A refusal: the result and the line; nothing committed or sent. */
async function expectRefused(h: Harness, intent: unknown, reason: GatewayRefusal): Promise<void> {
  expect(await h.gateway.place(intent)).toEqual({ kind: 'refused', reason });
  expect(h.s.logs).toContain(refusedLine(reason));
  expect(h.s.creates).toEqual([]);
  expect(h.s.commits).toEqual([]);
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
};

describe('an immediate close: what it sends', () => {
  it('goes immediate-or-cancel and reduce-only, never post-only, with no order group, and is committed as an immediate close', async () => {
    const h = setup();
    expect(await h.gateway.place(closeIntent())).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(h.s.creates).toHaveLength(1);
    const request = h.s.creates[0]!.request;
    expect(request).toEqual({
      ticker: 'KXTEST-1',
      bookSide: 'ask',
      yesPrice: 4900,
      count: 100,
      timeInForce: 'immediate_or_cancel',
      postOnly: false,
      reduceOnly: true,
      cancelOrderOnPause: false,
      clientOrderId: 'key-1',
      subaccount: 0,
    });
    expect('orderGroupId' in request).toBe(false);
    expect(h.s.creates[0]!.mayStillSend).toBe(true);
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.commits[0]).toMatchObject({ orderKey: 'key-1', ticker: 'KXTEST-1', bookSide: 'ask', yesPrice: 4900, count: 100, immediateClose: true, source: 'improvedbroccoli', subaccount: 0 });
    expect(h.s.logs).toEqual([LINE_CLOSE_PLACED]);
  });

  it.each([3, 63])('at account %i, the close\'s request and its commit name that account, not the primary one (step 12b)', async (account) => {
    const h = setup({ account: () => account });
    expect(await h.gateway.place(closeIntent())).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.creates[0]!.request.subaccount).toBe(account);
    expect(h.s.creates[0]!.request.reduceOnly).toBe(true);
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.commits[0]?.subaccount).toBe(account);
    expect(h.s.commits[0]?.immediateClose).toBe(true);
  });

  it('an immediate close refused not_found does not tell the keeper (it carries no group), but a resting order\'s does', async () => {
    const h = setup();
    h.s.queue.push(refusedCreate(404, 'not_found'));
    await h.gateway.place(closeIntent());
    expect(h.s.groupRefusals).toEqual([]);
    const r = setup();
    r.s.positions = {};
    r.s.queue.push(refusedCreate(404, 'not_found'));
    await r.gateway.place(restingIntent());
    expect(r.s.groupRefusals).toEqual([['GRP1', 'not_found']]);
  });

  it('a resting order is as it was: good-till-cancelled, post-only, cancelled on a pause, in the group, committed as no close', async () => {
    const h = setup();
    h.s.positions = {};
    expect(await h.gateway.place(restingIntent())).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    expect(h.s.creates[0]!.request).toEqual({
      ticker: 'KXTEST-1',
      bookSide: 'bid',
      yesPrice: 4900,
      count: 100,
      timeInForce: 'good_till_canceled',
      postOnly: true,
      reduceOnly: false,
      cancelOrderOnPause: true,
      clientOrderId: 'key-1',
      subaccount: 0,
      orderGroupId: 'GRP1',
    });
    expect(h.s.commits[0]?.immediateClose).toBe(false);
    expect(h.s.logs).toEqual(['gateway: an order was placed']);
    expect(h.s.trippedCalls).toBe(0); // a resting order never asks the trip
  });

  it('a close of a NO position goes as a bid on the YES book (a NO sell), the far side of a NO position', async () => {
    const h = setup();
    h.s.positions = { 'KXTEST-1': -200 };
    // sell NO at 51 cents = buy YES at 49 cents: a bid, the far side of a NO position; the YES ask of 51 is what it fills against
    expect(await h.gateway.place(closeIntent({ side: 'no', action: 'sell', price: 5100 }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]!.request).toMatchObject({ bookSide: 'bid', yesPrice: 4900, reduceOnly: true, timeInForce: 'immediate_or_cancel' });
  });

  it('an immediate close is no longer told to the keeper when Kalshi refuses it for a group, since it carries none', async () => {
    const h = setup();
    h.s.queue.push(refusedCreate(400, 'exceeded_order_group_contracts_limit'));
    await h.gateway.place(closeIntent());
    expect(h.s.groupRefusals).toEqual([]);
    const r = setup();
    r.s.positions = {};
    r.s.queue.push(refusedCreate(400, 'exceeded_order_group_contracts_limit'));
    await r.gateway.place(restingIntent());
    expect(r.s.groupRefusals).toEqual([['GRP1', 'exceeded_order_group_contracts_limit']]);
  });
});

describe('an immediate close: the order group (check 4)', () => {
  it('needs no saved group: none saved and not tripped is placed, and the group is never asked for', async () => {
    const orderGroupId = vi.fn(() => undefined);
    const h = setup({ groups: { orderGroupId, onOrderRefused: () => undefined, isTripped: () => false } });
    expect(await h.gateway.place(closeIntent())).toMatchObject({ kind: 'placed' });
    expect(orderGroupId).not.toHaveBeenCalled();
  });

  it('a resting order with no saved group is still refused no-order-group', async () => {
    const h = setup();
    h.s.group = undefined;
    h.s.positions = {};
    await expectRefused(h, restingIntent(), 'no-order-group');
  });

  it('a tripped group refuses it at check 4: before the pauses, the market read and everything after', async () => {
    const h = setup();
    h.s.tripped = true;
    // flat and a price far past the slippage limit: the trip is first
    h.s.positions = {};
    await expectRefused(h, closeIntent({ price: 100 }), 'group-tripped');
    expect(h.s.marketCalls).toEqual([]);
    expect(h.s.logs).toEqual([refusedLine('group-tripped')]);
  });

  it('a press of the kill switch under way and the environment are before it; the trading lock is not (decision 43, 65a)', async () => {
    const stopping = setup({ stopping: { isStopping: () => true, onChange: () => () => undefined } });
    stopping.s.tripped = true;
    await expectRefused(stopping, closeIntent(), 'stopping');
    // The trading lock lets an immediate close through, so the tripped group is what refuses it.
    const locked = setup({ tradingLocked: () => true });
    locked.s.tripped = true;
    await expectRefused(locked, closeIntent(), 'group-tripped');
    const simulated = setup({ synthetic: true });
    simulated.s.tripped = true;
    await expectRefused(simulated, closeIntent(), 'simulated');
  });

  it('no isTripped counts as tripped (fail closed)', async () => {
    const h = setup({ groups: { orderGroupId: () => 'GRP1', onOrderRefused: () => undefined } });
    await expectRefused(h, closeIntent(), 'group-tripped');
  });

  it('a throwing isTripped counts as tripped', async () => {
    const h = setup({
      groups: {
        orderGroupId: () => 'GRP1',
        onOrderRefused: () => undefined,
        isTripped: () => {
          throw new Error('boom');
        },
      },
    });
    await expectRefused(h, closeIntent(), 'group-tripped');
  });

  it.each([[undefined], [null], [0], [1], ['false'], [''], [{}], [true]])('an isTripped that answers %j (not a plain false) counts as tripped', async (answer) => {
    const h = setup();
    h.s.tripped = answer;
    await expectRefused(h, closeIntent(), 'group-tripped');
  });

  it('a group that trips after the checks refuses it right before the commit: nothing committed or sent', async () => {
    const h = setup();
    // the slippage limit's read of the book (its second) is the last read before the look again
    h.s.onBook = (n) => {
      if (n === 2) h.s.tripped = true;
    };
    await expectRefused(h, closeIntent(), 'group-tripped');
  });

  it('a group that trips after the commit withdraws the create (mayStillSend false): nothing sent, nothing placed', async () => {
    const h = setup();
    h.s.onCommit = () => {
      h.s.tripped = true;
    };
    const result = await h.gateway.place(closeIntent());
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.creates[0]?.mayStillSend).toBe(false);
    expect(result).toEqual({ kind: 'not-placed', orderKey: 'key-1', code: 'withdrawn' });
  });

  it('mayStillSend of a close has no group to equal: a keeper with no saved group does not withdraw it', async () => {
    const h = setup();
    h.s.group = undefined;
    h.s.onCommit = () => {
      h.s.group = undefined;
    };
    expect(await h.gateway.place(closeIntent())).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]?.mayStillSend).toBe(true);
  });

  it('a close\'s mayStillSend is also withdrawn by a press of the kill switch starting after the commit, as for any order', async () => {
    let stopping = false;
    const h = setup({ stopping: { isStopping: () => stopping, onChange: () => () => undefined } });
    h.s.onCommit = () => {
      stopping = true;
    };
    expect(await h.gateway.place(closeIntent())).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(h.s.creates[0]?.mayStillSend).toBe(false);
  });

  it('a resting order is judged by the group it carries, as before: a group changed after the commit withdraws it', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.onCommit = () => {
      h.s.group = 'GRP2';
    };
    expect(await h.gateway.place(restingIntent())).toMatchObject({ kind: 'not-placed', code: 'withdrawn' });
    expect(h.s.creates[0]?.mayStillSend).toBe(false);
  });
});

describe('an immediate close: the caps (check 10)', () => {
  it('not-a-close: a flat market', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, closeIntent(), 'not-a-close');
  });

  it('not-a-close: the near side (a buy of YES against a YES position)', async () => {
    const h = setup();
    // a bid at 51 cents (the ask) would fill within the slippage limit, but it adds to the position
    await expectRefused(h, closeIntent({ action: 'buy', price: 5100 }), 'not-a-close');
  });

  it('not-a-close: a count over the position (the part beyond would open the other side)', async () => {
    const h = setup();
    await expectRefused(h, closeIntent({ count: 300 }), 'not-a-close');
  });

  it('never-flip: a far-side resting order and the close together are over the position', async () => {
    const h = setup();
    h.s.resting = [rest('o1', 'KXTEST-1', 'ask', 200)];
    await expectRefused(h, closeIntent(), 'never-flip');
  });

  it('an order in flight on the far side counts too (never-flip), and one on the near side does not', async () => {
    const flight = (orderKey: string, bookSide: 'bid' | 'ask'): CommittedOrder => ({
      orderKey,
      source: 'improvedbroccoli',
      subaccount: 0,
      ticker: 'KXTEST-1',
      eventTicker: 'KXTEST',
      bookSide,
      yesPrice: 4900,
      count: 200,
      immediateClose: false,
      maxCost: 0,
      maxFee: 0,
      localDate: DATE,
      committedAtMs: NOW,
      state: 'unknown',
      stateAtMs: NOW,
      countedCost: 0,
      countedFee: 0,
      largestPaid: 4900,
      largestCount: 200,
    });
    const far = setup();
    far.s.orders.set('fl-1', flight('fl-1', 'ask'));
    await expectRefused(far, closeIntent(), 'never-flip');
    const near = setup();
    near.s.orders.set('fl-1', flight('fl-1', 'bid'));
    expect(await near.gateway.place(closeIntent())).toMatchObject({ kind: 'placed' });
  });

  describe('the orders in flight (KaDesk\'s decision 46 point 2)', () => {
    /** One of improvedbroccoli's own orders the store holds open, unlisted by Kalshi (an immediate-or-cancel order is never listed). */
    const stored = (orderKey: string, bookSide: 'bid' | 'ask', count: number, immediateClose: boolean, state: CommittedOrder['state']): CommittedOrder => ({
      orderKey,
      source: 'improvedbroccoli',
      subaccount: 0,
      ticker: 'KXTEST-1',
      eventTicker: 'KXTEST',
      bookSide,
      yesPrice: 4900,
      count,
      immediateClose,
      maxCost: 0,
      maxFee: 0,
      localDate: DATE,
      committedAtMs: NOW,
      state,
      stateAtMs: NOW,
      countedCost: 0,
      countedFee: 0,
      largestPaid: 4900,
      largestCount: count,
    });

    it('a second close beside the first, whose row is still accepted and unlisted, is placed when no other far-side order counts', async () => {
      const h = setup();
      // the first close is all of the position (2 contracts); under a plain sum the second would be 3 against 2
      h.s.orders.set('fl-1', stored('fl-1', 'ask', 200, true, 'accepted'));
      expect(await h.gateway.place(closeIntent({ count: 100 }))).toMatchObject({ kind: 'placed' });
      expect(h.s.creates[0]?.request).toMatchObject({ bookSide: 'ask', count: 100, reduceOnly: true });
    });

    it('with a far-side resting order listed on Kalshi, the second close is refused never-flip when everything plus it passes the position', async () => {
      const h = setup();
      h.s.resting = [rest('o1', 'KXTEST-1', 'ask', 100)];
      h.s.orders.set('fl-1', stored('fl-1', 'ask', 100, true, 'accepted'));
      await expectRefused(h, closeIntent({ count: 100 }), 'never-flip'); // 100 resting + 100 close in flight + 100 = 3 against 2
    });

    it('with a far-side resting order of improvedbroccoli\'s in flight, the second close is refused never-flip when everything plus it passes the position', async () => {
      const h = setup();
      h.s.orders.set('fl-1', stored('fl-1', 'ask', 100, false, 'unknown'));
      h.s.orders.set('fl-2', stored('fl-2', 'ask', 100, true, 'accepted'));
      await expectRefused(h, closeIntent({ count: 100 }), 'never-flip');
    });

    it('a far-side resting order of improvedbroccoli\'s in flight with a close that fits is still placed (the sum is 2 against 2)', async () => {
      const h = setup();
      h.s.orders.set('fl-1', stored('fl-1', 'ask', 100, false, 'unknown'));
      expect(await h.gateway.place(closeIntent({ count: 100 }))).toMatchObject({ kind: 'placed' });
    });

    it('a resting order\'s never-flip still counts an in-flight immediate close', async () => {
      const h = setup();
      h.s.bestBid = 4800;
      h.s.orders.set('fl-1', stored('fl-1', 'ask', 200, true, 'accepted'));
      // a resting ask of 1 contract beside a close of 2 against a position of 2
      await expectRefused(h, restingIntent({ action: 'sell', price: 4900 }), 'never-flip');
    });
  });

  it('is exempt from the per-order cap: 2 contracts against a position of 2 is placed (a resting order of 2 is refused)', async () => {
    const h = setup();
    expect(await h.gateway.place(closeIntent({ count: 200 }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]?.request.count).toBe(200);
    const r = setup();
    r.s.positions = {};
    await expectRefused(r, restingIntent({ count: 200 }), 'per-order-cap');
  });

  it('is exempt from the open-orders cap: 3 resting in the account still pass (a resting order is refused)', async () => {
    const world = (): Harness => {
      const h = setup();
      h.s.resting = [rest('o1', 'KXOTHER-1', 'bid'), rest('o2', 'KXOTHER-2', 'bid'), rest('o3', 'KXOTHER-3', 'bid')];
      return h;
    };
    expect(await world().gateway.place(closeIntent())).toMatchObject({ kind: 'placed' });
    const r = world();
    r.s.positions = {};
    await expectRefused(r, restingIntent(), 'open-orders-cap');
  });

  it('is not held by the market and event caps: a market and an event already at 3 contracts or more', async () => {
    // Documentation only: a valid close never adds exposure, so `judgeExposure` would pass it too and this can't fail on its own. The test
    // that proves an exemption is the open-orders one above (a resting order is refused where the close is placed).
    const h = setup();
    h.s.positions = { 'KXTEST-1': 300, 'KXTEST-2': 300 };
    h.s.resting = [rest('o1', 'KXTEST-1', 'bid', 100), rest('o2', 'KXTEST-2', 'bid', 100)];
    expect(await h.gateway.place(closeIntent())).toMatchObject({ kind: 'placed' });
  });

  it('the same close twice within 5 s is placed both times, and neither is in the identical-order list', async () => {
    const h = setup();
    expect(await h.gateway.place(closeIntent())).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    h.s.nowMs = NOW + 1_000;
    expect(await h.gateway.place(closeIntent())).toMatchObject({ kind: 'placed', orderKey: 'key-2' });
    // an order that matches the closes in market, side, price and count is not held back by them either
    h.s.positions = {};
    h.s.bestBid = 4800; // the close's ask of 4900 rests above this bid and below the ask, so it is a resting ask that doesn't cross
    expect(await h.gateway.place(restingIntent({ action: 'sell', price: 4900 }))).toMatchObject({ kind: 'placed', orderKey: 'key-3' });
  });

  it('a close identical to a resting order placed a second before is placed: the rule is for resting orders only', async () => {
    const h = setup();
    h.s.bestBid = 4800; // a resting ask of 4900 sits above this bid and below the ask, so it does not cross
    expect(await h.gateway.place(restingIntent({ action: 'sell', price: 4900 }))).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    h.s.nowMs = NOW + 1_000;
    // the same market, side (ask), YES price and count: a resting order of this kind would be refused identical
    expect(await h.gateway.place(closeIntent())).toMatchObject({ kind: 'placed', orderKey: 'key-2' });
    expect(h.s.creates[1]!.request).toMatchObject({ bookSide: 'ask', yesPrice: 4900, count: 100, timeInForce: 'immediate_or_cancel', reduceOnly: true });
  });

  it('a resting order is still refused identical within 5 s', async () => {
    const h = setup();
    h.s.positions = {};
    expect(await h.gateway.place(restingIntent())).toMatchObject({ kind: 'placed' });
    h.s.nowMs = NOW + 1_000;
    expect(await h.gateway.place(restingIntent())).toEqual({ kind: 'refused', reason: 'identical' });
  });
});

describe('an immediate close: the fee and the day (check 10)', () => {
  it('reads the date it counts against but not the day\'s cost, and the daily cap does not apply', async () => {
    const h = setup();
    h.s.dayCost = DAILY_CAP;
    expect(await h.gateway.place(closeIntent())).toMatchObject({ kind: 'placed' });
    expect(h.s.latestDateCalls).toBe(1);
    expect(h.s.dayCostCalls).toEqual([]);
    // its maximum cost and fee are worked out and committed as for any order, on the date it counts against
    expect(h.s.commits[0]).toMatchObject({ localDate: DATE });
    expect(h.s.commits[0]!.maxCost).toBeGreaterThan(0);
    expect(h.s.commits[0]!.maxFee).toBeGreaterThan(0);
  });

  it('a resting order at the same cap is refused daily-cap, and its day\'s cost is read', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.dayCost = DAILY_CAP;
    await expectRefused(h, restingIntent(), 'daily-cap');
    expect(h.s.dayCostCalls).toEqual([DATE]);
  });

  it('its own cost has no daily cap either: a close whose maximum cost alone is over the cap is placed', async () => {
    // 200 contracts of YES sold at 49 cents pay 51 cents each at the limit: 102,000,000 in $0.000001, over the cap of 10,000,000
    const h = setup();
    h.s.positions = { 'KXTEST-1': 20_000 };
    expect(await h.gateway.place(closeIntent({ count: 20_000 }))).toMatchObject({ kind: 'placed' });
    expect(h.s.commits[0]!.maxCost).toBeGreaterThan(DAILY_CAP);
    expect(h.s.dayCostCalls).toEqual([]);
  });

  it('is refused unpriced when its fee can not be read, as any order', async () => {
    const h = setup({ feeOf: async () => undefined });
    await expectRefused(h, closeIntent(), 'unpriced');
  });

  it('is refused store-failed when the latest date can not be read, as any order', async () => {
    const h = setup({
      ledger: {
        latestLocalDate: async () => {
          throw new Error('db');
        },
      },
    });
    await expectRefused(h, closeIntent(), 'store-failed');
  });
});

describe('an immediate close: the slippage limit (check 11; fluffyfiesta\'s decisions 26 point 3 and 28)', () => {
  it('a close at its limit (3 grid steps under the best bid of 49: 46) goes at that price; one step past it is slippage, nothing sent', async () => {
    const edge = setup();
    expect(await edge.gateway.place(closeIntent({ price: 4600 }))).toMatchObject({ kind: 'placed' });
    expect(edge.s.creates[0]!.request).toMatchObject({ bookSide: 'ask', yesPrice: 4600, timeInForce: 'immediate_or_cancel', reduceOnly: true });
    await expectRefused(setup(), closeIntent({ price: 4500 }), 'slippage');
  });

  it('a NO close counts its limit up from the best ask: a NO sell at 46 (a YES bid at 54, 3 steps over 51) goes; at 45 it is slippage', async () => {
    const edge = setup();
    edge.s.positions = { 'KXTEST-1': -200 };
    expect(await edge.gateway.place(closeIntent({ side: 'no', price: 4600 }))).toMatchObject({ kind: 'placed' });
    expect(edge.s.creates[0]!.request).toMatchObject({ bookSide: 'bid', yesPrice: 5400 });
    const past = setup();
    past.s.positions = { 'KXTEST-1': -200 };
    await expectRefused(past, closeIntent({ side: 'no', price: 4500 }), 'slippage');
  });

  it('there is no centre test: the limit counts grid steps from the best bid, not cents from the midpoint, and an empty own side needs no last trade', async () => {
    const wide = setup();
    wide.s.bestBid = 4000;
    wide.s.bestAsk = 6000; // midpoint 50: 42 is 8 cents from it, but 2 steps above the bid of 40, so it goes; 36 is 4 steps through it
    expect(await wide.gateway.place(closeIntent({ price: 4200 }))).toMatchObject({ kind: 'placed' });
    const past = setup();
    past.s.bestBid = 4000;
    past.s.bestAsk = 6000;
    await expectRefused(past, closeIntent({ price: 3600 }), 'slippage');
    const empty = setup();
    empty.s.bestAsk = null;
    empty.s.lastPrice = undefined;
    expect(await empty.gateway.place(closeIntent())).toMatchObject({ kind: 'placed' });
  });

  it('nothing-to-fill: no bid for an ask to fill against', async () => {
    const h = setup();
    h.s.bestBid = null;
    await expectRefused(h, closeIntent(), 'nothing-to-fill');
  });

  it('nothing-to-fill: no ask for a bid (a NO close) to fill against', async () => {
    const h = setup();
    h.s.positions = { 'KXTEST-1': -200 };
    h.s.bestAsk = null;
    await expectRefused(h, closeIntent({ side: 'no', action: 'sell', price: 5100 }), 'nothing-to-fill');
  });

  it('off-grid: the opposing best price is off the market\'s grid', async () => {
    const h = setup();
    h.s.bestBid = 4950;
    await expectRefused(h, closeIntent(), 'off-grid');
  });

  it.each([
    ['a $0 bid', { bestBid: 0 }],
    ['a $1 ask', { bestAsk: 10000 }],
    ['a crossed book', { bestBid: 5200, bestAsk: 5100 }],
    ['a locked book', { bestBid: 5100, bestAsk: 5100 }],
  ])('a book with %s is unreadable: a close and a NO close are refused book-not-live', async (_name, book) => {
    const close = setup();
    Object.assign(close.s, book);
    await expectRefused(close, closeIntent(), 'book-not-live');
    const noClose = setup();
    Object.assign(noClose.s, book);
    noClose.s.positions = { 'KXTEST-1': -200 };
    await expectRefused(noClose, closeIntent({ side: 'no', action: 'sell', price: 5100 }), 'book-not-live');
  });
});

describe('the book is read again for the slippage limit and the cross check (check 11 and check 13)', () => {
  it('a close is judged on the book as the second read gives it, not the first: a bid that rose to 50 puts the limit at 47, so a close at 46 is slippage', async () => {
    const h = setup();
    h.s.onBook = (n) => {
      if (n === 2) h.s.bestBid = 5000; // the first read (check 8) saw 4900/5100, where 46 is the limit; by the second the limit is 47
    };
    await expectRefused(h, closeIntent({ price: 4600 }), 'slippage');
    expect(h.s.bookCalls).toBe(2);
  });

  it('a resting order is judged for crossing on the second read, not the first: an ask that moved under the price refuses it', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.onBook = (n) => {
      if (n === 2) {
        h.s.bestBid = 4800;
        h.s.bestAsk = 4900; // the first read (5100) is not crossed by a bid of 5000; the second (4900) is
      }
    };
    await expectRefused(h, restingIntent({ price: 5000 }), 'would-cross');
    expect(h.s.bookCalls).toBe(2);
  });
});

describe('check 13: no extra press (fluffyfiesta\'s decision 15, cut 1), and would-cross', () => {
  it('a close needs no press: with none it is placed and sent once, and an extraPress left on the intent, whatever its value, is not read', async () => {
    for (const over of [{}, { extraPress: false }, { extraPress: true }, { extraPress: 'yes' }, { extraPress: null }]) {
      const h = setup();
      expect(await h.gateway.place(closeIntent(over))).toMatchObject({ kind: 'placed' });
      expect(h.s.creates).toHaveLength(1);
      expect(h.s.creates[0]?.request).toMatchObject({ reduceOnly: true, timeInForce: 'immediate_or_cancel' });
    }
  });

  it('a close that fails the slippage limit or the caps is still refused for that', async () => {
    await expectRefused(setup(), closeIntent({ price: 4500 }), 'slippage');
    const flat = setup();
    flat.s.positions = {};
    await expectRefused(flat, closeIntent(), 'not-a-close');
  });

  it('would-cross: a resting bid at the best ask', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, restingIntent({ price: 5100 }), 'would-cross');
  });

  it('would-cross: a resting bid above the best ask', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, restingIntent({ price: 5300 }), 'would-cross');
  });

  it('would-cross: a resting ask at the best bid, and below it', async () => {
    const at = setup();
    at.s.positions = {};
    await expectRefused(at, restingIntent({ action: 'sell', price: 4900 }), 'would-cross');
    const below = setup();
    below.s.positions = {};
    await expectRefused(below, restingIntent({ action: 'sell', price: 4700 }), 'would-cross');
  });

  it('would-cross: a NO buy that crosses (a NO buy at 51 cents is a YES ask at 49, the best bid)', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, restingIntent({ side: 'no', action: 'buy', price: 5100 }), 'would-cross');
  });

  it('would-cross holds whatever the intent carries (a leftover extraPress lets nothing through): an intent with no postOnly is post-only', async () => {
    const h = setup();
    h.s.positions = {};
    await expectRefused(h, restingIntent({ price: 5100, extraPress: true }), 'would-cross');
  });

  it('a resting order that does not cross is placed as before, with or without a leftover extraPress', async () => {
    const a = setup();
    a.s.positions = {};
    expect(await a.gateway.place(restingIntent({ price: 5000 }))).toMatchObject({ kind: 'placed' });
    const b = setup();
    b.s.positions = {};
    expect(await b.gateway.place(restingIntent({ price: 5000, extraPress: true }))).toMatchObject({ kind: 'placed' });
    expect(b.s.creates[0]?.request).toMatchObject({ postOnly: true, timeInForce: 'good_till_canceled', orderGroupId: 'GRP1' });
    const c = setup();
    c.s.positions = {};
    c.s.bestAsk = null; // an empty opposing side: nothing to cross
    c.s.lastPrice = 4900;
    expect(await c.gateway.place(restingIntent({ price: 5000 }))).toMatchObject({ kind: 'placed' });
  });

  it('a resting order has no band (fluffyfiesta\'s decision 28 points 3 and 4): a bid 39 cents under the book is placed, and one 19 cents over the ask is would-cross', async () => {
    const h = setup();
    h.s.positions = {};
    expect(await h.gateway.place(restingIntent({ price: 1000 }))).toMatchObject({ kind: 'placed' });
    const over = setup();
    over.s.positions = {};
    await expectRefused(over, restingIntent({ price: 7000 }), 'would-cross');
  });
});

describe('the intent: close', () => {
  it.each([['yes'], ['true'], [1], [0], [null], [{}], [[]]])('close %j (not a boolean) is malformed', async (v) => {
    const h = setup();
    expect(await h.gateway.place(closeIntent({ close: v }))).toEqual({ kind: 'refused', reason: 'malformed' });
    expect(h.s.logs).toEqual([refusedLine('malformed')]);
    expect(h.s.marketCalls).toEqual([]);
  });

  it('close: false is a resting order as today, and an absent close with a leftover extraPress is too', async () => {
    const a = setup();
    a.s.positions = {};
    expect(await a.gateway.place(restingIntent({ close: false }))).toMatchObject({ kind: 'placed' });
    expect(a.s.creates[0]?.request).toMatchObject({ postOnly: true, reduceOnly: false, orderGroupId: 'GRP1' });
    expect(a.s.commits[0]?.immediateClose).toBe(false);
    const b = setup();
    b.s.positions = {};
    expect(await b.gateway.place(restingIntent({ close: false, extraPress: false }))).toMatchObject({ kind: 'placed' });
    const c = setup();
    c.s.positions = {};
    expect(await c.gateway.place(restingIntent({ extraPress: true }))).toMatchObject({ kind: 'placed' });
    expect(c.s.creates[0]?.request.reduceOnly).toBe(false);
  });

  it('close: false with a position is judged as a resting order, not a close: a far-side resting order is its own caps', async () => {
    const h = setup();
    // the resting ask would sell the position: never-flip does not refuse it (1 of 2 contracts), and it rests in the group
    h.s.bestBid = 4800;
    expect(await h.gateway.place(restingIntent({ action: 'sell', price: 4900, close: false }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]?.request).toMatchObject({ bookSide: 'ask', timeInForce: 'good_till_canceled', orderGroupId: 'GRP1' });
  });
});

describe('the resend of a stored immediate close (step 9d-i, with step 9e-i)', () => {
  /** A close placed whose outcome is unknown: the store holds it `unknown`, and the lookup is asked. */
  async function placeUnknownClose(h: Harness): Promise<void> {
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(closeIntent())).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(h.s.orders.get('key-1')).toMatchObject({ immediateClose: true, state: 'unknown' });
  }
  const waiting = (h: Harness) => h.s.timers.filter((t) => !t.cleared && !t.fired);
  async function fireNext(h: Harness, atMs?: number): Promise<void> {
    if (atMs !== undefined) h.s.nowMs = atMs;
    const t = waiting(h)[0];
    expect(t).toBeDefined();
    t!.fired = true;
    t!.fn();
    await flush();
  }

  it('is resent as a close with the press it was sent with: a close\'s request, no group, the stored commit again', async () => {
    const h = setup();
    await placeUnknownClose(h);
    h.s.group = undefined; // a resent close needs no group
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]!.request).toEqual(h.s.creates[0]!.request);
    expect(h.s.creates[1]!.request).toMatchObject({ clientOrderId: 'key-1', timeInForce: 'immediate_or_cancel', reduceOnly: true, postOnly: false, cancelOrderOnPause: false });
    expect('orderGroupId' in h.s.creates[1]!.request).toBe(false);
    expect(h.s.creates[1]!.mayStillSend).toBe(true);
    expect(h.s.commits).toHaveLength(2);
    expect(h.s.commits[1]).toEqual(h.s.commits[0]);
    expect(h.s.logs).toContain(LINE_CLOSE_RESENT);
    expect(h.s.logs).not.toContain('gateway: an order was resent and placed');
    // it reads no day's cost, as the first send did not
    expect(h.s.dayCostCalls).toEqual([]);
  });

  it('judges the slippage limit again on the fresh book with its stored price: a bid more than 3 steps over it holds the resend back; at 3 it goes at the stored price', async () => {
    const h = setup();
    await placeUnknownClose(h);
    h.s.bestBid = 5300; // a limit of 50: the stored price of 49 is 4 steps through the bid
    h.s.bestAsk = 5500;
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.logs).toContain('gateway: a resend was refused (slippage); it is tried again while the order is fresh');
    // the bid eases to 52: its limit is 49, the stored price, so the next pass resends at 49, not at a price from the fresh book
    h.s.bestBid = 5200;
    await fireNext(h, NOW + 14_000);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]!.request).toMatchObject({ bookSide: 'ask', yesPrice: 4900 });
    expect(h.s.logs).toContain(LINE_CLOSE_RESENT);
  });

  it('is judged against the position again: a position that no longer covers it holds the resend back (not-a-close)', async () => {
    const h = setup();
    await placeUnknownClose(h);
    h.s.positions = {};
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.logs).toContain('gateway: a resend was refused (not-a-close); it is tried again while the order is fresh');
  });

  it('a tripped group holds the resend back (group-tripped)', async () => {
    const h = setup();
    await placeUnknownClose(h);
    h.s.tripped = true;
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.logs).toContain('gateway: a resend was refused (group-tripped); it is tried again while the order is fresh');
  });

  it('a stored resting order is resent as before: in the group, post-only', async () => {
    const h = setup();
    h.s.positions = {};
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(restingIntent())).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]!.request).toMatchObject({ postOnly: true, timeInForce: 'good_till_canceled', reduceOnly: false, orderGroupId: 'GRP1' });
    expect(h.s.logs).toContain('gateway: an order was resent and placed');
  });
});
