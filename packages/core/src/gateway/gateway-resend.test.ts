/**
 * The gateway's lookup and resend, step 9d-i, KaDesk's decision 45 points 2 to 4: when the gateway asks the order lookup, what it writes for each
 * verdict, the one resend of an order that is not on Kalshi (same client order ID, the stored facts, counted once),
 * and `stop`. The lookup's own rules are in order-lookup.test.ts; here the lookup is driven through the gateway with timers
 * fired by hand, and every stand-in lets every check pass.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, KalshiOrder, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { AuditInput, CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from '../ledger/types';
import { createGateway, DAILY_CAP, RESEND_WITHIN_MS, type GatewayLedger, type GatewayOptions } from './gateway';

/**
 * Production takes an order only while the owner's setting is on (Kenning's decision 38). The tests stand the setting in here, for the module the
 * gateway reads: production is allowed only while `lock.open`, which starts on in every test.
 */
const lock = vi.hoisted(() => ({ open: true }));
vi.mock('./production', () => ({
  ordersAllowedIn: (environment: string): boolean => environment === 'production' && lock.open,
}));
afterEach(() => {
  lock.open = true;
});

const NOW = 1_700_000_000_000;
const DATE = '2026-11-18';
const INTENT = { ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 100, count: 100 } as const;

const LINE_RESENT = 'gateway: an order was resent and placed';
const LINE_NEVER_SENT = 'gateway: an order committed but never sent is ended';
const LINE_NOT_FOUND = 'gateway: an order whose outcome was unknown was not found on Kalshi; it is ended as not placed';
const LINE_HANDLER_FAILED = 'order lookup: an order could not be settled; it is looked up again';
const refusedLine = (reason: string): string => `gateway: a resend was refused (${reason}); it is tried again while the order is fresh`;

const placed = (orderId = 'ORD1'): CreateOutcome => ({ kind: 'placed', orderId, fillCount: 0, remainingCount: 100, tsMs: 1 });
const refusedCreate = (status: number, code: string): CreateOutcome => ({ kind: 'refused', status, code: code as never });

/** Lets every promise chain that can run, run. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
};

/** Timers the test fires by hand: the lookup's `setTimer` and `clearTimer`. */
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

type Overrides = Partial<Omit<GatewayOptions, 'ledger' | 'orders'>> & { ledger?: Partial<GatewayLedger>; orders?: Partial<GatewayOptions['orders']> };

/** An order as the store holds it right after its commit. */
function committedFrom(input: OrderCommitInput): CommittedOrder {
  return {
    ...input,
    committedAtMs: input.atMs,
    state: 'committed',
    stateAtMs: input.atMs,
    countedCost: input.maxCost,
    countedFee: input.maxFee,
    largestPaid: input.yesPrice,
    largestCount: input.count,
  };
}

/** An order the store holds, from before this run (or another account's order), unknown unless said otherwise. */
const stored = (over: Partial<CommittedOrder> = {}): CommittedOrder => ({
  orderKey: 'old-1',
  source: 'improvedbroccoli',
  subaccount: 0,
  ticker: 'KXTEST-1',
  eventTicker: 'KXTEST',
  bookSide: 'bid',
  yesPrice: 100,
  count: 100,
  immediateClose: false,
  maxCost: 0,
  maxFee: 0,
  localDate: DATE,
  committedAtMs: NOW - 1_000,
  state: 'unknown',
  stateAtMs: NOW - 1_000,
  countedCost: 0,
  countedFee: 0,
  largestPaid: 100,
  largestCount: 100,
  ...over,
});

/** A Kalshi order listing, by default the resting order of the gateway's first order. */
const kalshiOrder = (over: Partial<KalshiOrder> = {}): KalshiOrder => ({
  orderId: 'ORD-K',
  clientOrderId: 'key-1',
  ticker: 'KXTEST-1',
  bookSide: 'bid',
  status: 'resting',
  yesPrice: 100,
  fillCount: 0,
  remainingCount: 100,
  initialCount: 100,
  ...over,
});

const OPEN_STATES = ['committed', 'unknown', 'accepted', 'cancel-asked'];
const ENDING_KINDS = ['refused', 'canceled', 'executed'];

/** Whether a stored order has the facts of a commit, as the real store compares them (order-events.ts, `commitOrder`). */
function sameFacts(kept: CommittedOrder, input: OrderCommitInput): boolean {
  return (
    kept.source === input.source &&
    kept.subaccount === input.subaccount &&
    kept.ticker === input.ticker &&
    kept.eventTicker === input.eventTicker &&
    kept.bookSide === input.bookSide &&
    kept.yesPrice === input.yesPrice &&
    kept.count === input.count &&
    kept.immediateClose === input.immediateClose &&
    kept.maxCost === input.maxCost &&
    kept.maxFee === input.maxFee &&
    kept.localDate === input.localDate
  );
}

function setup(overrides: Overrides = {}) {
  const ft = fakeTimers();
  const s = {
    nowMs: NOW,
    events: [] as string[],
    creates: [] as { request: OrderRequest; mayStillSend: boolean | undefined }[],
    cancels: [] as { orderId: string; ticker: string; priority: string | undefined }[],
    commits: [] as OrderCommitInput[],
    steps: [] as OrderStepInput[][],
    audits: [] as AuditInput[],
    logs: [] as string[],
    /** The store: commits go in, steps (while `applySteps`) change them, by the real store's rules (see `record`). */
    orders: new Map<string, CommittedOrder>(),
    /** Each order's latest row, for the real store's repeat rule (an order put in `orders` directly has none: its state stands for it). */
    latest: new Map<string, { kind: string; orderId?: string; code?: string }>(),
    /** The orders the store has an `accepted` row for. */
    accepted: new Set<string>(),
    queue: [] as CreateOutcome[],
    /**
     * What the next commits do, one each: 'throw' stores the order and throws; 'lost' throws and stores nothing; 'committed' answers committed
     * (for a resend, which the store answers repeat); 'repeat' stores the order and answers repeat (for a new order: a store that held the key).
     */
    commitModes: [] as ('throw' | 'lost' | 'committed' | 'repeat')[],
    /** What Kalshi lists to the lookup (a read with no status), and as resting orders (the checks' read). */
    listed: [] as KalshiOrder[],
    resting: [] as KalshiOrder[],
    lookups: [] as Record<string, unknown>[],
    latched: false,
    group: 'GRP1' as string | undefined,
    base: 0,
    fee: '0.07',
    feeUnread: false,
    lastFill: undefined as number | undefined,
    asOf: NOW + 200_000,
    storeDown: false,
    openDown: false,
    applySteps: true,
    held: new Set<string>(),
    /** Runs inside the latch's question. */
    onLatch: undefined as undefined | (() => void),
    keys: 0,
  };
  const { ledger: ledgerOverrides, orders: ordersOverrides, ...rest } = overrides;
  const options: GatewayOptions = {
    environment: 'production',
    synthetic: false,
    orders: {
      getOrders: async (q) => {
        if (q.status === 'resting') return { kind: 'ok', orders: s.resting, cursor: '', skipped: 0 };
        s.lookups.push(q as Record<string, unknown>);
        return { kind: 'ok', orders: s.listed, cursor: '', skipped: 0 };
      },
      getHistoricalOrders: async () => ({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
      historicalCutoff: async () => ({ kind: 'ok', ordersUpdatedMs: 0 }),
      create: async (request, opts) => {
        s.events.push(`create ${request.ticker}`);
        const may = opts?.mayStillSend?.();
        s.creates.push({ request, mayStillSend: may });
        if (may === false) return { kind: 'refused', status: 0, code: 'withdrawn' };
        return s.queue.shift() ?? placed(`ORD${s.creates.length}`);
      },
      cancel: async (orderId, ticker, priority) => {
        s.cancels.push({ orderId, ticker, priority });
        return { kind: 'canceled', reducedBy: 100 };
      },
      ...ordersOverrides,
    },
    latch: {
      isLatched: () => {
        s.onLatch?.();
        return s.latched;
      },
      onChange: () => () => undefined,
    },
    tradingLocked: () => false,
    groups: { orderGroupId: () => s.group, onOrderRefused: () => undefined },
    ledger: {
      isReady: () => true,
      commitOrder: async (input): Promise<OrderCommitResult> => {
        s.events.push(`commit ${input.ticker}`);
        s.commits.push(input);
        const mode = s.commitModes.shift();
        if (mode === 'lost') throw new Error('call timed out');
        // As the real store: the same key with the same facts is a repeat, only while the order awaits a resend (committed, or unknown and
        // not ended); other facts, or any other state, are refused (a throw).
        const kept = s.orders.get(input.orderKey);
        if (kept === undefined) s.orders.set(input.orderKey, committedFrom(input));
        else if (!sameFacts(kept, input)) throw new Error('the order key is taken by another order');
        else if (kept.state !== 'committed' && kept.state !== 'unknown') throw new Error('the order is not awaiting a resend');
        if (mode === 'throw') throw new Error('call timed out');
        if (mode === 'committed') return 'committed';
        if (mode === 'repeat') return 'repeat';
        return kept === undefined ? 'committed' : 'repeat';
      },
      dayCost: async () => s.base + [...s.orders.values()].reduce((sum, c) => sum + c.maxCost + c.maxFee, 0),
      latestLocalDate: async () => undefined,
      getOrder: async (key) => {
        if (s.storeDown) throw new Error('db');
        return s.orders.get(key);
      },
      openOrders: async () => {
        if (s.openDown) throw new Error('db');
        return [...s.orders.values()].filter((c) => OPEN_STATES.includes(c.state));
      },
      ...ledgerOverrides,
    },
    steps: {
      // `s.steps` has every batch handed over. The store (while `applySteps`) takes each step by the real one's rules (order-events.ts,
      // `addOrderStep`): an `unknown` once an `accepted` row exists is a repeat; a step the same as the latest row (kind, order ID, code) is a
      // repeat, so a second `unknown` writes nothing and the order's `stateAtMs` stays; a row after the end is written but the state stays.
      record: (steps) => {
        s.steps.push([...steps]);
        if (!s.applySteps) return;
        for (const st of steps) {
          const cur = s.orders.get(st.orderKey);
          if (cur === undefined) continue;
          if (st.kind === 'unknown' && (s.accepted.has(st.orderKey) || cur.state === 'accepted')) continue;
          const last = s.latest.get(st.orderKey) ?? { kind: cur.state, orderId: cur.orderId, code: cur.code };
          if (last.kind === st.kind && (last.orderId ?? null) === (st.orderId ?? null) && (last.code ?? null) === (st.code ?? null)) continue;
          s.latest.set(st.orderKey, { kind: st.kind, ...(st.orderId === undefined ? {} : { orderId: st.orderId }), ...(st.code === undefined ? {} : { code: st.code }) });
          if (st.kind === 'accepted') s.accepted.add(st.orderKey);
          if (ENDING_KINDS.includes(cur.state) && !ENDING_KINDS.includes(st.kind)) continue;
          s.orders.set(st.orderKey, {
            ...cur,
            state: st.kind as CommittedOrder['state'],
            stateAtMs: st.atMs,
            ...(st.orderId === undefined ? {} : { orderId: st.orderId }),
            ...(st.code === undefined ? {} : { code: st.code }),
          });
        }
      },
      holds: (key) => s.held.has(key),
    },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 100, bestAsk: 300 }),
    market: async (ticker) => ({ ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] }) as unknown as Market,
    feeOf: async () => (s.feeUnread ? undefined : { eventTicker: 'KXTEST', largestSince: () => parseExactDecimal(s.fee)! }),
    portfolio: { positions: async () => ({ markets: [], events: [] }), userDataTimestamp: async () => s.asOf },
    account: () => 0,
    exchangeStatus: async () => ({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: async () => [{ exchangeIndex: null, enabled: false }],
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => s.lastFill,
    log: (line) => {
      s.logs.push(line);
    },
    audit: (row) => {
      s.audits.push(row);
    },
    now: () => s.nowMs,
    localDate: () => DATE,
    newOrderKey: () => {
      s.keys += 1;
      return `key-${s.keys}`;
    },
    lookupTimers: { setTimer: ft.setTimer, clearTimer: ft.clearTimer },
    ...rest,
  };
  const gateway = createGateway(options);
  return { s, gateway, ft };
}

type Harness = ReturnType<typeof setup>;

/** An order placed and sent, whose outcome is unknown (the store holds it `unknown`, as the tracker would write it). */
async function placeUnknown(overrides: Overrides = {}, outcome: CreateOutcome = { kind: 'unknown' }): Promise<Harness> {
  const h = setup(overrides);
  h.s.queue.push(outcome);
  expect(await h.gateway.place(INTENT)).toMatchObject({ kind: 'unknown', orderKey: 'key-1' });
  return h;
}

/** The store holds the order as the tracker would have written it after the unknown step (for a harness whose tracker is its own). */
function markUnknown(h: Harness): void {
  const cur = h.s.orders.get('key-1')!;
  h.s.orders.set('key-1', { ...cur, state: 'unknown', stateAtMs: NOW });
}

/** Fires the timer that waits (the oldest), at the PC time `atMs` when given, and lets the pass it starts run. */
async function fireNext(h: Harness, atMs?: number): Promise<void> {
  if (atMs !== undefined) h.s.nowMs = atMs;
  const waiting = h.ft.waiting();
  expect(waiting.length).toBeGreaterThan(0);
  h.ft.fire(waiting[0]!);
  await flush();
}

/** One order's maximum cost and fee, from a run of its own. */
async function oneOrderCost(): Promise<number> {
  const probe = setup();
  await probe.gateway.place(INTENT);
  const c = probe.s.commits[0]!;
  expect(c.maxCost + c.maxFee).toBeGreaterThan(0);
  return c.maxCost + c.maxFee;
}

const unknownStep = (atMs = NOW): OrderStepInput => ({ orderKey: 'key-1', kind: 'unknown', atMs });
const notFoundStep = (atMs: number): OrderStepInput => ({ orderKey: 'key-1', kind: 'refused', atMs, code: 'not-found' });

describe('when the gateway asks the lookup', () => {
  it.each([
    ['an unknown outcome', { kind: 'unknown' } as CreateOutcome],
    ['a refusal that does not prove nothing was placed', refusedCreate(500, 'internal_error')],
  ])('%s: the lookup is asked, its pass 2 s later, by the order key', async (_name, outcome) => {
    const h = await placeUnknown({}, outcome);
    const { s, ft } = h;
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(2_000);
    expect(s.lookups).toEqual([]); // nothing is looked up before the timer
    s.listed = [kalshiOrder()];
    await fireNext(h);
    expect(s.lookups).toHaveLength(1);
    expect(s.lookups[0]).toMatchObject({ ticker: 'KXTEST-1', subaccount: 0 });
    expect(s.lookups[0]).not.toHaveProperty('status');
    expect(s.creates).toHaveLength(1);
    expect(s.steps).toEqual([[unknownStep()], [{ orderKey: 'key-1', kind: 'accepted', atMs: NOW, orderId: 'ORD-K' }]]);
  });

  it('a placed order does not ask it', async () => {
    const { s, gateway, ft } = setup();
    expect(await gateway.place(INTENT)).toMatchObject({ kind: 'placed' });
    expect(ft.timers).toEqual([]);
    expect(s.lookups).toEqual([]);
  });

  it("place's catch after a commit (a throw after the create) asks it", async () => {
    let created = false;
    const { s, gateway, ft } = setup({
      orders: {
        create: async () => {
          created = true;
          return placed('ORD-LATE');
        },
      },
      now: () => {
        if (created) throw new Error('clock');
        return NOW;
      },
    });
    expect(await gateway.place(INTENT)).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    expect(s.commits).toHaveLength(1);
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(2_000);
  });

  describe('a failed commit', () => {
    const LANDED = 'gateway: a commit that failed had landed; the order is ended, never sent';

    it('whose store read failed: ended not-sent once the store answers, never sent (abandoned)', async () => {
      const h = setup();
      const { s, gateway, ft } = h;
      s.commitModes.push('throw'); // the commit lands, the call fails
      s.storeDown = true;
      expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'store-failed' });
      expect(s.logs).toContain('gateway: a commit that failed could not be looked up; the order is not sent, and is looked up later');
      expect(s.steps).toEqual([]);
      expect(ft.waiting()).toHaveLength(1);
      expect(ft.waiting()[0]?.ms).toBe(2_000);

      // the store is still down: nothing is settled, the lookup waits
      await fireNext(h);
      expect(s.steps).toEqual([]);
      expect(ft.waiting()).toHaveLength(1);
      expect(ft.waiting()[0]?.ms).toBe(10_000);

      // the store answers: the order is ended, with the line, and nothing was ever sent
      s.storeDown = false;
      await fireNext(h, NOW + 12_000);
      expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'refused', atMs: NOW + 12_000, code: 'not-sent' }]]);
      expect(s.logs).toContain(LINE_NEVER_SENT);
      expect(s.creates).toEqual([]);
      expect(s.lookups).toEqual([]); // never looked for on Kalshi: it was abandoned here
    });

    it('whose store read timed out is asked too (the 5 s deadline)', async () => {
      const gate = new Promise<CommittedOrder | undefined>(() => undefined);
      const deadlines = fakeTimers(); // the gateway's own deadlines (the checks' and the commit lookup's)
      const { s, gateway, ft } = setup({
        ledger: { getOrder: () => gate },
        setTimer: deadlines.setTimer,
        clearTimer: deadlines.clearTimer,
      });
      s.commitModes.push('throw');
      const result = gateway.place(INTENT);
      await flush();
      expect(deadlines.waiting()).toHaveLength(1);
      expect(deadlines.waiting()[0]?.ms).toBe(5_000);
      deadlines.fire(deadlines.waiting()[0]!); // the 5 s deadline
      expect(await result).toEqual({ kind: 'refused', reason: 'store-failed' });
      expect(ft.waiting()).toHaveLength(1);
      expect(ft.waiting()[0]?.ms).toBe(2_000);
    });

    it('that the store holds after all (it answers): ended by the gateway at once, the lookup not asked', async () => {
      const { s, gateway, ft } = setup();
      s.commitModes.push('throw');
      expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'store-failed' });
      expect(s.logs).toContain(LANDED);
      expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'refused', atMs: NOW, code: 'not-sent' }]]);
      expect(ft.timers).toEqual([]);
    });

    it('that the store does not hold (it answers): nothing written, the lookup not asked', async () => {
      const { s, gateway, ft } = setup();
      s.commitModes.push('lost');
      expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'store-failed' });
      expect(s.steps).toEqual([]);
      expect(ft.timers).toEqual([]);
    });
  });
});

describe('lookUpOpen and lookUp', () => {
  it("lookUpOpen takes the store's open unknown orders (and only those the lookup settles), at once", async () => {
    const { s, gateway, ft } = setup();
    s.orders.set('old-1', stored({ orderKey: 'old-1' }));
    s.orders.set('old-2', stored({ orderKey: 'old-2', state: 'committed', committedAtMs: NOW - 100_000, stateAtMs: NOW - 100_000 }));
    s.orders.set('acc', stored({ orderKey: 'acc', state: 'accepted', orderId: 'ORD-ACC' }));
    s.orders.set('kal', stored({ orderKey: 'kal', source: 'kalshi' }));
    s.listed = [kalshiOrder({ clientOrderId: 'old-1' })];
    await gateway.lookUpOpen();
    expect(s.lookups).toHaveLength(2); // old-1 and old-2, each by its own read
    expect(s.steps).toEqual([
      [{ orderKey: 'old-1', kind: 'accepted', atMs: NOW, orderId: 'ORD-K' }],
      // old-2 is on no list, and is no send of this run: ended
      [{ orderKey: 'old-2', kind: 'refused', atMs: NOW, code: 'not-found' }],
    ]);
    expect(ft.waiting()).toEqual([]);
    expect(s.creates).toEqual([]);
    expect(s.commits).toEqual([]);
  });

  it('lookUpOpen resolves when the store cannot be read, and tries again by its timer', async () => {
    const { s, gateway, ft } = setup();
    s.openDown = true;
    await expect(gateway.lookUpOpen()).resolves.toBeUndefined();
    expect(s.steps).toEqual([]);
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(10_000);
  });

  it('lookUp(key) asks for one order: its pass 2 s later, and it never throws', async () => {
    const h = setup();
    const { s, gateway, ft } = h;
    s.orders.set('old-1', stored({ orderKey: 'old-1' }));
    s.listed = [kalshiOrder({ clientOrderId: 'old-1' })];
    expect(gateway.lookUp('old-1')).toBeUndefined();
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(2_000);
    expect(s.lookups).toEqual([]);
    await fireNext(h);
    expect(s.steps).toEqual([[{ orderKey: 'old-1', kind: 'accepted', atMs: NOW, orderId: 'ORD-K' }]]);
    expect(() => gateway.lookUp(undefined as never)).not.toThrow();
  });
});

describe('a found order', () => {
  it.each([
    ['resting', 'accepted'],
    ['canceled', 'canceled'],
    ['executed', 'executed'],
  ] as const)('Kalshi lists it %s: the %s step with its order ID, and no resend', async (status, kind) => {
    const h = await placeUnknown();
    const { s } = h;
    s.listed = [kalshiOrder({ status })];
    await fireNext(h, NOW + 1_000);
    expect(s.steps).toEqual([[unknownStep()], [{ orderKey: 'key-1', kind, atMs: NOW + 1_000, orderId: 'ORD-K', ...(kind === 'canceled' ? { count: 100 } : {}) }]]);
    expect(s.creates).toHaveLength(1);
    expect(s.commits).toHaveLength(1);
    expect(s.logs).not.toContain(LINE_RESENT);
  });

  it('a resting one can be cancelled before the store has its step: by the order ID Kalshi reported', async () => {
    const h = await placeUnknown();
    const { s, gateway } = h;
    s.applySteps = false; // the store's step has not landed
    s.listed = [kalshiOrder({ orderId: 'ORD-FOUND' })];
    await fireNext(h);
    expect(s.steps.at(-1)).toEqual([{ orderKey: 'key-1', kind: 'accepted', atMs: NOW, orderId: 'ORD-FOUND' }]);
    expect(s.orders.get('key-1')?.orderId).toBeUndefined();
    expect(await gateway.cancel('key-1')).toEqual({ kind: 'canceled' });
    expect(s.cancels).toEqual([{ orderId: 'ORD-FOUND', ticker: 'KXTEST-1', priority: 'cancel' }]);
  });

  it('a canceled one is not made cancellable that way: the store has no order ID, so no cancel is sent', async () => {
    const h = await placeUnknown();
    const { s, gateway } = h;
    s.applySteps = false;
    s.listed = [kalshiOrder({ status: 'canceled' })];
    await fireNext(h);
    expect(await gateway.cancel('key-1')).toEqual({ kind: 'not-sent', reason: 'not-accepted' });
    expect(s.cancels).toEqual([]);
  });

  it('a tracker with no holds counts as holding every order: the lookup acts on none (nothing read, written or sent)', async () => {
    const batches: OrderStepInput[][] = [];
    const h = await placeUnknown({ steps: { record: (steps) => void batches.push([...steps]) } });
    markUnknown(h); // this tracker does not write the store
    h.s.listed = [kalshiOrder()];
    await fireNext(h);
    expect(h.s.lookups).toEqual([]);
    expect(batches).toEqual([[unknownStep()]]);
    expect(h.s.creates).toHaveLength(1);
    expect(h.ft.waiting()).toHaveLength(1);
    expect(h.ft.waiting()[0]?.ms).toBe(10_000);

    // an order that is on no list is not resent or ended either
    h.s.listed = [];
    await fireNext(h, NOW + 13_000);
    expect(h.s.lookups).toEqual([]);
    expect(batches).toEqual([[unknownStep()]]);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.commits).toHaveLength(1);
  });

  it('a tracker with no holds: the scan of the open orders acts on none either', async () => {
    const batches: OrderStepInput[][] = [];
    const { s, gateway } = setup({ steps: { record: (steps) => void batches.push([...steps]) } });
    s.orders.set('old-1', stored({ orderKey: 'old-1' }));
    s.listed = [kalshiOrder({ clientOrderId: 'old-1' })];
    await gateway.lookUpOpen();
    expect(s.lookups).toEqual([]);
    expect(batches).toEqual([]);
  });

  it('an order the tracker holds a step for is left alone this pass, and settled once it is released', async () => {
    const h = await placeUnknown();
    const { s, ft } = h;
    s.listed = [kalshiOrder()];
    s.held.add('key-1');
    await fireNext(h);
    expect(s.lookups).toEqual([]);
    expect(s.steps).toEqual([[unknownStep()]]);
    expect(ft.waiting()[0]?.ms).toBe(10_000);
    s.held.clear();
    await fireNext(h);
    expect(s.steps).toHaveLength(2);
  });

  it('a holds that throws counts as held', async () => {
    const h = await placeUnknown({
      steps: {
        record: () => undefined,
        holds: () => {
          throw new Error('tracker');
        },
      },
    });
    markUnknown(h);
    h.s.listed = [kalshiOrder()];
    await fireNext(h);
    expect(h.s.lookups).toEqual([]);
    expect(h.s.creates).toHaveLength(1);
  });

  it('an order client without the historical reads leaves the order unsettled and counted, not resent', async () => {
    const h = await placeUnknown({ orders: { getHistoricalOrders: undefined, historicalCutoff: undefined } as never });
    const { s, ft } = h;
    await fireNext(h, NOW + 3_000);
    expect(s.steps).toEqual([[unknownStep()]]);
    expect(s.creates).toHaveLength(1);
    expect(s.commits).toHaveLength(1);
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(10_000);
  });
});

describe('an order that is not on Kalshi, within 60 s: the resend', () => {
  it('RESEND_WITHIN_MS is 60 s', () => {
    expect(RESEND_WITHIN_MS).toBe(60_000);
  });

  it('is sent once with the same client order ID and the stored facts, in the current group, with its commit answered repeat', async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.nowMs = NOW + 3_000; // within the identical-order window of 5 s as well
    s.group = 'GRP2';
    s.fee = '0.7'; // the fee read only has to answer: the stored fee stands
    await fireNext(h);
    expect(s.commits).toHaveLength(2);
    expect(s.commits[1]).toEqual(s.commits[0]); // the same key and facts, with the commit's own time
    expect(s.creates).toHaveLength(2);
    expect(s.creates[1]?.request).toEqual({ ...s.creates[0]?.request, orderGroupId: 'GRP2' });
    expect(s.creates[1]?.request.clientOrderId).toBe('key-1');
    expect(s.creates[1]?.mayStillSend).toBe(true);
    expect(s.steps).toEqual([[unknownStep()], [{ orderKey: 'key-1', kind: 'accepted', atMs: NOW + 3_000, orderId: 'ORD2' }]]);
    expect(s.logs).toContain(LINE_RESENT);
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    // no identical-order refusal, and no new key
    expect(s.keys).toBe(1);
    expect(s.logs.some((l) => l.includes('(identical)'))).toBe(false);
  });

  it('re-picks the group of its market index at the resend: none saved by then (Kenning\'s decision 39) means nothing is sent', async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.nowMs = NOW + 3_000;
    s.group = undefined;
    await fireNext(h);
    expect(s.creates).toHaveLength(1);
    expect(s.commits).toHaveLength(1);
    expect(s.logs).toContain('gateway: a resend was refused (no-order-group); it is tried again while the order is fresh');
  });

  describe('on a market of index 3 (Kenning\'s decision 39: the group is re-picked by the order\'s own index)', () => {
    const byIndex: Record<number, string | undefined> = {};
    /** A stand-in that answers per index (G0 for 0, G3 for 3), and a market of index 3. */
    const index3 = (): Overrides => {
      byIndex[0] = 'G0';
      byIndex[3] = 'G3';
      return {
        groups: { orderGroupId: (index) => byIndex[index], onOrderRefused: () => undefined },
        market: async (ticker) => ({ ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 3, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] }) as unknown as Market,
      };
    };

    it("the resent create carries index 3's group, not index 0's", async () => {
      const h = await placeUnknown(index3());
      const { s } = h;
      expect(s.creates[0]?.request.orderGroupId).toBe('G3');
      await fireNext(h, NOW + 3_000);
      expect(s.creates).toHaveLength(2);
      expect(s.creates[1]?.request.orderGroupId).toBe('G3');
      expect(s.creates[1]?.request.clientOrderId).toBe('key-1');
      expect(s.logs).toContain(LINE_RESENT);
    });

    it("only index 0's group changing leaves the resend going with G3", async () => {
      const h = await placeUnknown(index3());
      const { s } = h;
      byIndex[0] = 'G0-replaced';
      await fireNext(h, NOW + 3_000);
      expect(s.creates).toHaveLength(2);
      expect(s.creates[1]?.request.orderGroupId).toBe('G3');
      expect(s.logs).toContain(LINE_RESENT);
    });
  });

  it('a resend that is placed leaves the lookup nothing to wait for', async () => {
    const h = await placeUnknown();
    await fireNext(h, NOW + 3_000);
    expect(h.ft.waiting()).toEqual([]); // placed: the lookup is done with it
    expect(h.s.creates).toHaveLength(2);
  });

  it('is not added to the recent orders: an identical order placed after the first one aged out is not refused', async () => {
    const h = await placeUnknown();
    const { s, gateway } = h;
    await fireNext(h, NOW + 10_000);
    expect(s.creates).toHaveLength(2);
    // the first order left the identical-order window (5 s); a resend that had joined it would hold a new identical order back
    expect(await gateway.place(INTENT)).toMatchObject({ kind: 'placed', orderKey: 'key-2' });
  });

  it('counts once in the open orders: the stored order is left out of those in flight', async () => {
    const h = await placeUnknown();
    const { s } = h;
    // two other open orders of improvedbroccoli's (in another event): with the resend, the cap of 3 is met, not passed
    for (const i of [1, 2]) s.orders.set(`other-${i}`, stored({ orderKey: `other-${i}`, state: 'accepted', orderId: `ORD-X${i}`, eventTicker: 'OTHER', ticker: 'KXOTHER-1', committedAtMs: NOW - 5_000 }));
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(2);
    expect(s.logs).toContain(LINE_RESENT);
  });

  it('still refuses when others fill the open orders cap without it', async () => {
    const h = await placeUnknown();
    const { s } = h;
    for (const i of [1, 2, 3]) s.orders.set(`other-${i}`, stored({ orderKey: `other-${i}`, state: 'accepted', orderId: `ORD-X${i}`, eventTicker: 'OTHER', ticker: 'KXOTHER-1', committedAtMs: NOW - 5_000 }));
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(1);
    expect(s.commits).toHaveLength(1);
    expect(s.logs).toContain(refusedLine('open-orders-cap'));
  });

  it("counts once in the day's cost: only a day's cost already over the cap refuses (spent > cap, the stored order inside it)", async () => {
    const one = await oneOrderCost();
    // room for the first order to the cent: the day's cost with it is exactly the cap
    const h = setup();
    h.s.base = DAILY_CAP - one;
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(INTENT)).toMatchObject({ kind: 'unknown' });
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(2); // spent == cap: not refused (adding the order again would have been)
    expect(h.s.logs).toContain(LINE_RESENT);
  });

  it("refuses daily-cap when the day's cost, the stored order in it, is past the cap", async () => {
    const one = await oneOrderCost();
    const h = setup();
    h.s.base = DAILY_CAP - one;
    h.s.queue.push({ kind: 'unknown' });
    await h.gateway.place(INTENT);
    h.s.base += 1; // spent == cap + 1
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.logs).toContain(refusedLine('daily-cap'));
  });

  it('a stored order of 2 contracts sent while the caps were lifted is refused per-order-cap when resent after the caps are restored (nothing sent), and the next pass tries again', async () => {
    let lifted = true;
    // placeUnknown places INTENT (1 contract); a 2-contract order is placed here instead
    const two = setup({ capsLifted: () => lifted });
    two.s.queue.push({ kind: 'unknown' });
    expect(await two.gateway.place({ ...INTENT, count: 200 })).toMatchObject({ kind: 'unknown', orderKey: 'key-1' });
    expect(two.s.orders.get('key-1')?.count).toBe(200);
    lifted = false;
    await fireNext(two, NOW + 3_000);
    expect(two.s.logs).toContain(refusedLine('per-order-cap'));
    expect(two.s.commits).toHaveLength(1);
    expect(two.s.creates).toHaveLength(1);
    expect(two.ft.waiting()).toHaveLength(1);
  });

  it.each([
    ['the latch', 'latched', (s: Harness['s']) => void (s.latched = true), (s: Harness['s']) => void (s.latched = false)],
    ['a read that is behind (positions-behind)', 'positions-behind', (s: Harness['s']) => void (s.lastFill = NOW + 300_000), (s: Harness['s']) => void (s.lastFill = undefined)],
    ['an unpriced market', 'unpriced', (s: Harness['s']) => void (s.feeUnread = true), (s: Harness['s']) => void (s.feeUnread = false)],
  ])('goes through the other checks: %s refuses it (nothing sent, no row), and the next pass tries again', async (_name, reason, set, clear) => {
    const h = await placeUnknown();
    const { s, ft } = h;
    set(s);
    await fireNext(h, NOW + 3_000);
    expect(s.logs).toContain(refusedLine(reason));
    expect(s.logs).toContain(LINE_HANDLER_FAILED);
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    expect(s.commits).toHaveLength(1);
    expect(s.creates).toHaveLength(1);
    expect(s.steps).toEqual([[unknownStep()]]); // not ended
    expect(s.audits).toHaveLength(1); // only the first order's row: a refusal within the window writes none
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(10_000);

    // the next pass: the check passes now, and the resend goes
    clear(s);
    await fireNext(h, NOW + 13_000);
    expect(s.commits).toHaveLength(2);
    expect(s.creates).toHaveLength(2);
    expect(s.logs).toContain(LINE_RESENT);
    expect(s.steps.at(-1)).toEqual([{ orderKey: 'key-1', kind: 'accepted', atMs: NOW + 13_000, orderId: 'ORD2' }]);
  });

  it('a commit answered committed (not repeat) refuses store-failed: nothing sent, no failed-commit lookup', async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.commitModes.push('committed');
    await fireNext(h, NOW + 3_000);
    expect(s.commits).toHaveLength(2);
    expect(s.creates).toHaveLength(1);
    expect(s.logs).toContain(refusedLine('store-failed'));
    expect(s.steps).toEqual([[unknownStep()]]);
    expect(s.logs.some((l) => l.startsWith('gateway: a commit that failed'))).toBe(false);
  });

  it('a commit that throws refuses store-failed too: nothing sent, no failed-commit lookup, never ended not-sent', async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.commitModes.push('throw');
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(1);
    expect(s.logs).toContain(refusedLine('store-failed'));
    expect(s.logs.some((l) => l.startsWith('gateway: a commit that failed'))).toBe(false);
    expect(s.steps).toEqual([[unknownStep()]]);
  });

  it("the resend's audit row: kind intent, the market and the key, placed with the code resend", async () => {
    const h = await placeUnknown();
    const { s } = h;
    expect(s.audits).toHaveLength(1);
    expect(s.audits[0]).toMatchObject({ kind: 'intent', ticker: 'KXTEST-1', orderKey: 'key-1', outcome: 'unknown' });
    await fireNext(h, NOW + 3_000);
    expect(s.audits).toHaveLength(2);
    expect(s.audits[1]).toEqual({ atMs: NOW + 3_000, source: 'core', kind: 'intent', ticker: 'KXTEST-1', orderKey: 'key-1', outcome: 'placed', code: 'resend' });
  });

  it("a resend Kalshi refuses (proves nothing placed): not-placed with Kalshi's code, the refused step, the line, its row", async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.queue.push(refusedCreate(400, 'invalid_order'));
    await fireNext(h, NOW + 3_000);
    expect(s.steps.at(-1)).toEqual([{ orderKey: 'key-1', kind: 'refused', atMs: NOW + 3_000, code: 'invalid_order' }]);
    expect(s.logs).toContain('gateway: an order was not placed (invalid_order)');
    expect(s.logs).not.toContain(LINE_RESENT);
    expect(s.audits.at(-1)).toEqual({ atMs: NOW + 3_000, source: 'core', kind: 'intent', ticker: 'KXTEST-1', orderKey: 'key-1', outcome: 'not-placed', code: 'invalid_order' });
  });

  it("a resend refused in a way that does not prove nothing was placed: its audit row is unknown, with Kalshi's code", async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.queue.push(refusedCreate(500, 'internal_error'));
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(2);
    expect(s.audits.at(-1)).toEqual({ atMs: NOW + 3_000, source: 'core', kind: 'intent', ticker: 'KXTEST-1', orderKey: 'key-1', outcome: 'unknown', code: 'internal_error' });
  });

  it.each(['maxCost', 'maxFee'] as const)("the resend keeps the stored order's %s: committed as stored, not computed again", async (field) => {
    const h = await placeUnknown();
    const { s } = h;
    // a stored order whose maximum differs from what the checks would compute now (the store compares them: other facts are refused)
    const kept = { ...s.orders.get('key-1')!, [field]: s.orders.get('key-1')![field] + 7 };
    s.orders.set('key-1', kept);
    await fireNext(h, NOW + 3_000);
    expect(s.commits).toHaveLength(2);
    expect(s.commits[1]).toMatchObject({ orderKey: 'key-1', maxCost: kept.maxCost, maxFee: kept.maxFee });
    expect(s.creates).toHaveLength(2);
    expect(s.logs).toContain(LINE_RESENT);
    expect(s.logs).not.toContain(refusedLine('store-failed'));
  });

  it("the day's cost is read for the stored order's date, not today's", async () => {
    const dates: string[] = [];
    const h = await placeUnknown({
      ledger: {
        dayCost: async (date) => {
          dates.push(date);
          return 0;
        },
      },
    });
    const { s } = h;
    expect(dates).toEqual([DATE]); // the first order's
    // an order committed before midnight, resent after it: its own date is the day it counts in
    s.orders.set('key-1', { ...s.orders.get('key-1')!, localDate: '2026-11-17' });
    await fireNext(h, NOW + 3_000);
    expect(dates).toEqual([DATE, '2026-11-17']);
    expect(s.commits[1]).toMatchObject({ orderKey: 'key-1', localDate: '2026-11-17' });
    expect(s.creates).toHaveLength(2);
    expect(s.logs).toContain(LINE_RESENT);
  });

  it('a resend whose outcome is unknown is looked up again, with its resend spent: the next not-found ends it', async () => {
    const h = await placeUnknown();
    const { s, ft } = h;
    s.queue.push({ kind: 'unknown' });
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(2);
    expect(s.commits).toHaveLength(2);
    expect(s.audits.at(-1)).toEqual({ atMs: NOW + 3_000, source: 'core', kind: 'intent', ticker: 'KXTEST-1', orderKey: 'key-1', outcome: 'unknown' });
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(2_000);

    // still not on Kalshi, and still within the minute: no second resend
    await fireNext(h, NOW + 6_000);
    expect(s.creates).toHaveLength(2);
    expect(s.commits).toHaveLength(2);
    expect(s.steps).toEqual([[unknownStep()], [unknownStep(NOW + 3_000)], [notFoundStep(NOW + 6_000)]]);
    expect(s.logs).toContain(LINE_NOT_FOUND);
    expect(s.logs).not.toContain(LINE_RESENT);
  });
});

describe('an order that is not on Kalshi, and is ended', () => {
  it('past 60 s of its commit: ended refused, not-found, with the line, nothing resent', async () => {
    const h = await placeUnknown();
    const { s } = h;
    await fireNext(h, NOW + RESEND_WITHIN_MS + 1);
    expect(s.steps).toEqual([[unknownStep()], [notFoundStep(NOW + RESEND_WITHIN_MS + 1)]]);
    expect(s.logs).toContain(LINE_NOT_FOUND);
    expect(s.commits).toHaveLength(1);
    expect(s.creates).toHaveLength(1);
    expect(s.logs.some((l) => l.startsWith('gateway: a resend was refused'))).toBe(false);
  });

  it('at exactly 60 s of its commit it is still resent', async () => {
    const h = await placeUnknown();
    await fireNext(h, NOW + RESEND_WITHIN_MS);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.logs).toContain(LINE_RESENT);
    expect(h.s.logs).not.toContain(LINE_NOT_FOUND);
  });

  it("the minute counts from the order's commit, not from its latest step: an order that turned unknown late is still ended 60 s on", async () => {
    const h = await placeUnknown();
    const { s } = h;
    // the store shows the unknown outcome at 30 s (a later step than the commit): 40 s of it, but 70 s of the commit
    s.orders.set('key-1', { ...s.orders.get('key-1')!, stateAtMs: NOW + 30_000 });
    await fireNext(h, NOW + 70_000);
    expect(s.creates).toHaveLength(1);
    expect(s.commits).toHaveLength(1);
    expect(s.steps.at(-1)).toEqual([notFoundStep(NOW + 70_000)]);
    expect(s.logs).toContain(LINE_NOT_FOUND);
    expect(s.logs).not.toContain(LINE_RESENT);
  });

  it('one this run did not send (no send began): ended even within the minute', async () => {
    const h = setup();
    const { s, gateway } = h;
    s.orders.set('old-1', stored({ orderKey: 'old-1' })); // committed one second ago, by an earlier run
    await gateway.lookUpOpen();
    expect(s.steps).toEqual([[{ orderKey: 'old-1', kind: 'refused', atMs: NOW, code: 'not-found' }]]);
    expect(s.logs).toContain(LINE_NOT_FOUND);
    expect(s.commits).toEqual([]);
    expect(s.creates).toEqual([]);
  });

  it('one this run committed and abandoned (its commit failed) is ended not-sent, never resent, even within the minute', async () => {
    const h = setup();
    h.s.commitModes.push('throw');
    h.s.storeDown = true;
    await h.gateway.place(INTENT);
    h.s.storeDown = false;
    await fireNext(h, NOW + 3_000);
    expect(h.s.creates).toEqual([]);
    expect(h.s.commits).toHaveLength(1);
  });

  it('a resend that the checks refuse as the minute runs out is kept, then ended on the next pass, after the lookup has looked again', async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.nowMs = NOW + RESEND_WITHIN_MS - 1_000;
    // the clock passes the minute while the checks run, and the latch is set
    s.onLatch = () => {
      s.nowMs = NOW + RESEND_WITHIN_MS + 1_000;
      s.latched = true;
    };
    await fireNext(h);
    const audits = s.audits.length;
    expect(s.creates).toHaveLength(1);
    expect(s.logs).toContain('gateway: a resend was refused (latched); the order is looked up once more before it is ended');
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    expect(s.steps.at(-1)).toEqual([unknownStep()]);
    s.onLatch = undefined;
    await fireNext(h, NOW + RESEND_WITHIN_MS + 11_000);
    expect(s.creates).toHaveLength(1);
    expect(s.steps.at(-1)).toEqual([notFoundStep(NOW + RESEND_WITHIN_MS + 11_000)]);
    expect(s.logs).toContain(LINE_NOT_FOUND);
    expect(s.audits).toHaveLength(audits); // an order the lookup ends is its own step, not an audit row
  });
});

describe("a resend's own unknown outcome (G1)", () => {
  it('the lookup waits for Kalshi to catch up past the resend: not ended while its data is behind, ended once past it and still absent', async () => {
    const h = await placeUnknown();
    const { s, ft } = h;
    s.queue.push({ kind: 'unknown' });
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(2);
    expect(s.steps).toEqual([[unknownStep()], [unknownStep(NOW + 3_000)]]);
    // the store wrote nothing for the second unknown: its time of the outcome is still the first one's
    expect(s.orders.get('key-1')).toMatchObject({ state: 'unknown', stateAtMs: NOW });
    expect(s.lookups).toHaveLength(1);

    // Kalshi's data is past the order's first unknown time (NOW + 2 s), but not past the resend's (NOW + 3 s, plus the 2 s margin)
    s.asOf = NOW + 3_000 + 2_000 - 1;
    await fireNext(h, NOW + 6_000);
    expect(s.steps).toEqual([[unknownStep()], [unknownStep(NOW + 3_000)]]); // not ended
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    expect(s.lookups).toHaveLength(1); // nothing was read: Kalshi was behind
    expect(s.creates).toHaveLength(2);
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(10_000);

    // caught up past the resend, and the order is still on no list: ended
    s.asOf = NOW + 3_000 + 2_000;
    await fireNext(h, NOW + 16_000);
    expect(s.lookups).toHaveLength(2);
    expect(s.steps.at(-1)).toEqual([notFoundStep(NOW + 16_000)]);
    expect(s.logs).toContain(LINE_NOT_FOUND);
    expect(s.creates).toHaveLength(2);
  });

  it('a resend refused order_already_exists (an open order holds the ID), then looked up absent: never ended', async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.queue.push(refusedCreate(409, 'order_already_exists'));
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(2);
    expect(s.steps).toEqual([[unknownStep()], [unknownStep(NOW + 3_000)]]);

    // absent again, caught up: the order is kept, however often it is looked up, within the minute and past it
    for (const at of [NOW + 6_000, NOW + 20_000, NOW + RESEND_WITHIN_MS + 30_000, NOW + RESEND_WITHIN_MS + 90_000]) {
      await fireNext(h, at);
      expect(s.steps.some((batch) => batch.some((st) => st.kind === 'refused'))).toBe(false);
      expect(s.logs).not.toContain(LINE_NOT_FOUND);
      expect(s.creates).toHaveLength(2);
    }
    expect(s.logs).toContain(LINE_HANDLER_FAILED);
    expect(h.ft.waiting()).toHaveLength(1);
    expect(h.ft.waiting()[0]?.ms).toBe(10_000);
    expect(s.orders.get('key-1')?.state).toBe('unknown');
  });

  it('a first send refused order_already_exists, then looked up absent past the minute: never ended', async () => {
    const h = await placeUnknown({}, refusedCreate(409, 'order_already_exists'));
    const { s } = h;
    for (const at of [NOW + RESEND_WITHIN_MS + 30_000, NOW + RESEND_WITHIN_MS + 90_000]) {
      await fireNext(h, at);
      expect(s.steps.some((batch) => batch.some((st) => st.kind === 'refused'))).toBe(false);
      expect(s.logs).not.toContain(LINE_NOT_FOUND);
    }
    expect(s.orders.get('key-1')?.state).toBe('unknown');
  });
});

describe('a resend and the tracker (G2, G4)', () => {
  it('G2: the tracker takes a step for the order while the resend checks run: nothing is sent, the order is kept', async () => {
    const h = await placeUnknown();
    const { s, ft } = h;
    s.onLatch = () => s.held.add('key-1');
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(1);
    expect(s.steps).toEqual([[unknownStep()]]);
    expect(s.logs).toContain(LINE_HANDLER_FAILED);
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    expect(s.logs).not.toContain(LINE_RESENT);
    expect(s.audits).toHaveLength(1); // no row for a resend that did not go
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(10_000);
  });

  it('G2: the held step settled the order (accepted): the next pass finds the store settled, and sends nothing', async () => {
    const h = await placeUnknown();
    const { s, ft } = h;
    s.onLatch = () => s.held.add('key-1');
    await fireNext(h, NOW + 3_000);
    s.onLatch = undefined;
    s.held.clear();
    s.orders.set('key-1', { ...s.orders.get('key-1')!, state: 'accepted', stateAtMs: NOW + 3_500, orderId: 'ORD-T' });
    await fireNext(h, NOW + 13_000);
    expect(s.creates).toHaveLength(1);
    expect(s.logs).not.toContain(LINE_RESENT);
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    expect(s.steps).toEqual([[unknownStep()]]);
    expect(ft.waiting()).toEqual([]);
  });

  it('G2: the resend was not spent: released with the order still unknown, the next pass resends it', async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.onLatch = () => s.held.add('key-1');
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(1);
    s.onLatch = undefined;
    s.held.clear();
    await fireNext(h, NOW + 13_000);
    expect(s.creates).toHaveLength(2);
    expect(s.logs).toContain(LINE_RESENT);
    expect(s.steps.at(-1)).toEqual([{ orderKey: 'key-1', kind: 'accepted', atMs: NOW + 13_000, orderId: 'ORD2' }]);
  });

  it('G2: a tracker whose holds throws at the recheck counts as holding: nothing is sent, the order is kept and looked up again', async () => {
    const h = await placeUnknown();
    const { s, ft } = h;
    // the lookup's own questions are answered (not held); the resend's recheck, after the checks, throws
    s.onLatch = () => {
      s.held.has = () => {
        throw new Error('tracker');
      };
    };
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(1);
    expect(s.logs).toContain('gateway: a resend was held back (the tracker holds a step for the order); it is looked up again');
    expect(s.logs).not.toContain(LINE_RESENT);
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    expect(s.steps).toEqual([[unknownStep()]]);
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(10_000);
  });

  it('G4: the minute passes while the resend checks run (all of them pass): nothing sent, kept, and ended on the next pass', async () => {
    const h = await placeUnknown();
    const { s, ft } = h;
    s.nowMs = NOW + RESEND_WITHIN_MS - 1_000;
    s.onLatch = () => {
      s.nowMs = NOW + RESEND_WITHIN_MS + 1_000; // the latch is not set: every check passes
    };
    await fireNext(h);
    const audits = s.audits.length;
    expect(s.creates).toHaveLength(1);
    expect(s.logs).toContain('gateway: a resend went past its minute during its checks; the order is looked up once more before it is ended');
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    expect(s.logs).not.toContain(LINE_RESENT);
    expect(ft.waiting()).toHaveLength(1);
    s.onLatch = undefined;
    await fireNext(h, NOW + RESEND_WITHIN_MS + 11_000);
    expect(s.creates).toHaveLength(1);
    expect(s.steps.at(-1)).toEqual([notFoundStep(NOW + RESEND_WITHIN_MS + 11_000)]);
    expect(s.logs).toContain(LINE_NOT_FOUND);
    expect(s.audits).toHaveLength(audits);
    expect(ft.waiting()).toEqual([]);
  });

  it('the minute passes and the tracker holds the order meanwhile: nothing sent and nothing ended; the held step settles it', async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.nowMs = NOW + RESEND_WITHIN_MS - 1_000;
    s.onLatch = () => {
      s.nowMs = NOW + RESEND_WITHIN_MS + 1_000;
      s.held.add('key-1'); // the first create landed late: the feed's accepted is in the tracker's queue
    };
    await fireNext(h);
    expect(s.creates).toHaveLength(1);
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    // the tracker writes its step: the store shows the order accepted, and the next pass leaves it alone
    s.onLatch = undefined;
    s.held.clear();
    s.orders.set('key-1', { ...s.orders.get('key-1')!, state: 'accepted', stateAtMs: NOW + RESEND_WITHIN_MS + 2_000, orderId: 'ORD-LATE' });
    await fireNext(h, NOW + RESEND_WITHIN_MS + 11_000);
    expect(s.creates).toHaveLength(1);
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    expect(s.steps.some((batch) => batch.some((st) => st.kind === 'refused'))).toBe(false);
  });
});

describe('a send that returned while the store still shows the order committed (G6)', () => {
  it('is looked up on Kalshi: found, and the step is written', async () => {
    const h = setup();
    const { s, gateway } = h;
    s.applySteps = false; // the tracker's `unknown` step has not landed: the store still says committed
    s.queue.push({ kind: 'unknown' });
    expect(await gateway.place(INTENT)).toMatchObject({ kind: 'unknown', orderKey: 'key-1' });
    expect(s.orders.get('key-1')?.state).toBe('committed');
    s.listed = [kalshiOrder()];
    await fireNext(h, NOW + 1_000);
    expect(s.lookups).toHaveLength(1);
    expect(s.steps).toEqual([[unknownStep()], [{ orderKey: 'key-1', kind: 'accepted', atMs: NOW + 1_000, orderId: 'ORD-K' }]]);
    expect(s.creates).toHaveLength(1);
  });

  it('and found absent, it is ended, not resent (the store never showed it unknown)', async () => {
    const h = setup();
    const { s, gateway } = h;
    s.applySteps = false;
    s.queue.push({ kind: 'unknown' });
    await gateway.place(INTENT);
    await fireNext(h, NOW + 1_000);
    expect(s.lookups).toHaveLength(1);
    expect(s.steps.at(-1)).toEqual([notFoundStep(NOW + 1_000)]);
    expect(s.creates).toHaveLength(1);
    expect(s.commits).toHaveLength(1);
  });

  it('a send still under way is not looked up: the order stays sending', async () => {
    let release: (outcome: CreateOutcome) => void = () => undefined;
    const gate = new Promise<CreateOutcome>((resolve) => {
      release = resolve;
    });
    const h = setup({ orders: { create: () => gate } });
    const { s, gateway } = h;
    const placing = gateway.place(INTENT);
    await flush(); // committed, the create is out and unanswered
    expect(s.orders.get('key-1')?.state).toBe('committed');
    s.listed = [kalshiOrder()];
    await gateway.lookUpOpen();
    expect(s.lookups).toEqual([]);
    expect(s.steps).toEqual([]);
    release({ kind: 'unknown' });
    expect(await placing).toMatchObject({ kind: 'unknown', orderKey: 'key-1' });
  });
});

describe('the lookup as the gateway wires it', () => {
  it("is told the clock offset the gateway measures: it waits for Kalshi past it, and reads from the commit as Kalshi's clock has it", async () => {
    const h = await placeUnknown({ clock: { offsetMs: () => 2_000, kalshiNow: () => NOW } });
    const { s } = h;
    // the unknown time (NOW) and the 2 s margin are passed, but not with the offset of 2 s
    s.asOf = NOW + 3_000;
    await fireNext(h, NOW + 3_000);
    expect(s.lookups).toEqual([]);
    expect(s.creates).toHaveLength(1);
    s.asOf = NOW + 4_000;
    await fireNext(h, NOW + 13_000);
    expect(s.lookups).toHaveLength(1);
    expect(s.lookups[0]).toMatchObject({ minTs: Math.floor((NOW + 2_000 - 600_000) / 1000) });
  });

  it('a new order whose commit the store answers repeat is abandoned: never sent, and ended not-sent by the lookup', async () => {
    const { s, gateway } = setup();
    s.commitModes.push('repeat'); // a store that held the key already
    expect(await gateway.place(INTENT)).toEqual({ kind: 'refused', reason: 'store-failed' });
    expect(s.creates).toEqual([]);
    expect(s.orders.get('key-1')?.state).toBe('committed');
    await gateway.lookUpOpen();
    expect(s.steps).toEqual([[{ orderKey: 'key-1', kind: 'refused', atMs: NOW, code: 'not-sent' }]]);
    expect(s.logs).toContain(LINE_NEVER_SENT);
    expect(s.lookups).toEqual([]); // never looked for on Kalshi
  });

  it('a first send refused without proving nothing was placed (a 500) is not held as existing: not on Kalshi past the minute, it is ended', async () => {
    const h = await placeUnknown({}, refusedCreate(500, 'internal_error'));
    const { s } = h;
    await fireNext(h, NOW + RESEND_WITHIN_MS + 30_000);
    expect(s.steps.at(-1)).toEqual([notFoundStep(NOW + RESEND_WITHIN_MS + 30_000)]);
    expect(s.logs).toContain(LINE_NOT_FOUND);
    expect(s.orders.get('key-1')?.state).toBe('refused');
  });

  it('a resend refused the same way is not held as existing either: the next not-found ends the order', async () => {
    const h = await placeUnknown();
    const { s } = h;
    s.queue.push(refusedCreate(500, 'internal_error'));
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(2);
    await fireNext(h, NOW + 6_000);
    expect(s.creates).toHaveLength(2);
    expect(s.steps.at(-1)).toEqual([notFoundStep(NOW + 6_000)]);
    expect(s.logs).toContain(LINE_NOT_FOUND);
  });
});

describe("a resend and the gateway's turn", () => {
  /** A market read that can be held: after `hold()` every read waits for `release()`; `reads` counts the reads begun. */
  function gated() {
    let pending: Promise<void> | undefined;
    let open: () => void = () => undefined;
    const gate = {
      reads: 0,
      hold: (): void => {
        pending = new Promise<void>((resolve) => {
          open = resolve;
        });
      },
      release: (): void => {
        pending = undefined;
        open();
      },
    };
    const market = async (ticker: string): Promise<Market> => {
      gate.reads += 1;
      if (pending !== undefined) await pending;
      return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
    };
    return { gate, market };
  }

  it("its checks wait for an intent whose checks are under way: they start once it has committed or been refused", async () => {
    const { gate, market } = gated();
    const h = await placeUnknown({ market });
    const { gateway } = h;
    expect(gate.reads).toBe(1);
    gate.hold();
    const other = gateway.place({ ...INTENT, ticker: 'KXTEST-2' });
    await flush();
    expect(gate.reads).toBe(2); // the intent's checks are held at their market read
    await fireNext(h, NOW + 3_000);
    expect(gate.reads).toBe(2); // the resend's checks wait for the intent's turn
    gate.release();
    await other;
    await flush();
    expect(gate.reads).toBe(3); // and run after it
  });

  it("an intent's checks wait for a resend whose checks are under way: they start once it has committed or been refused", async () => {
    const { gate, market } = gated();
    const h = await placeUnknown({ market });
    const { gateway } = h;
    expect(gate.reads).toBe(1);
    gate.hold();
    await fireNext(h, NOW + 3_000);
    expect(gate.reads).toBe(2); // the resend's checks are held at their market read
    const other = gateway.place({ ...INTENT, ticker: 'KXTEST-2' });
    await flush();
    expect(gate.reads).toBe(2); // the intent's checks wait for the resend's turn
    gate.release();
    await other;
    await flush();
    expect(gate.reads).toBe(3); // and run after it
  });
});

describe("a resend and the owner's setting (no cash ceiling, KaDesk's decision 60)", () => {
  /** An order placed with the setting on, whose outcome is unknown. */
  async function inProduction(extra: Overrides = {}): Promise<{ h: Harness }> {
    lock.open = true;
    const h = await placeUnknown(extra);
    return { h };
  }

  it('the setting turned off meanwhile refuses the resend (nothing sent, no row), and the next pass tries again', async () => {
    const { h } = await inProduction();
    const { s, ft } = h;
    lock.open = false;
    await fireNext(h, NOW + 3_000);
    expect(s.logs).toContain(refusedLine('production-off'));
    expect(s.logs).toContain(LINE_HANDLER_FAILED);
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    expect(s.commits).toHaveLength(1);
    expect(s.creates).toHaveLength(1);
    expect(s.steps).toEqual([[unknownStep()]]);
    expect(s.audits).toHaveLength(1);
    expect(ft.waiting()).toHaveLength(1);
    expect(ft.waiting()[0]?.ms).toBe(10_000);

    lock.open = true;
    await fireNext(h, NOW + 13_000);
    expect(s.commits).toHaveLength(2);
    expect(s.creates).toHaveLength(2);
    expect(s.logs).toContain(LINE_RESENT);
    expect(s.steps.at(-1)).toEqual([{ orderKey: 'key-1', kind: 'accepted', atMs: NOW + 13_000, orderId: 'ORD2' }]);
  });
});

describe('stop() and the lookup', () => {
  it('clears the lookup timer, and nothing is looked up or written after it', async () => {
    const h = await placeUnknown();
    const { s, gateway, ft } = h;
    s.listed = [kalshiOrder()];
    const timer = ft.timers[0]!;
    expect(ft.waiting()).toHaveLength(1);
    gateway.stop();
    expect(timer.cleared).toBe(true);
    expect(ft.waiting()).toEqual([]);
    timer.fn(); // even a timer that fires anyway does nothing
    await flush();
    expect(s.lookups).toEqual([]);
    expect(s.steps).toEqual([[unknownStep()]]);
    expect(s.creates).toHaveLength(1);
  });

  it('lookUpOpen and lookUp after it do nothing and do not throw', async () => {
    const { s, gateway, ft } = setup();
    s.orders.set('old-1', stored({ orderKey: 'old-1' }));
    gateway.stop();
    await expect(gateway.lookUpOpen()).resolves.toBeUndefined();
    expect(() => gateway.lookUp('old-1')).not.toThrow();
    await flush();
    expect(ft.timers).toEqual([]);
    expect(s.lookups).toEqual([]);
    expect(s.steps).toEqual([]);
  });

  it('a resend not yet begun is not sent after it: stopped refuses it', async () => {
    const h = await placeUnknown();
    const { s, gateway } = h;
    // the pass starts, and the gateway is stopped while the resend's checks run
    s.onLatch = () => gateway.stop();
    await fireNext(h, NOW + 3_000);
    expect(s.creates).toHaveLength(1);
    expect(s.commits).toHaveLength(1);
  });
});

describe('a resend and the trading account (step 12b)', () => {
  it('goes in the stored order\'s account: the commit and the request carry subaccount 3 when the order was placed there and the account is still 3', async () => {
    const acct: { v: number | undefined } = { v: 3 };
    const h = await placeUnknown({ account: () => acct.v });
    const { s } = h;
    expect(s.commits[0]?.subaccount).toBe(3);
    expect(s.creates[0]?.request.subaccount).toBe(3);
    await fireNext(h, NOW + 3_000);
    expect(s.commits).toHaveLength(2);
    expect(s.commits[1]?.subaccount).toBe(3);
    expect(s.creates).toHaveLength(2);
    expect(s.creates[1]?.request.subaccount).toBe(3);
    expect(s.logs).toContain(LINE_RESENT);
  });

  it.each([
    ['another account now (3, the order is in 0)', 3],
    ['no account now', undefined],
  ])('%s refuses the resend (no-subaccount): nothing committed or sent, and the lookup keeps the order', async (_name, now) => {
    const acct: { v: number | undefined } = { v: 0 };
    const h = await placeUnknown({ account: () => acct.v });
    const { s, ft } = h;
    acct.v = now;
    await fireNext(h, NOW + 3_000);
    expect(s.logs).toContain(refusedLine('no-subaccount'));
    expect(s.logs).toContain(LINE_HANDLER_FAILED);
    expect(s.logs).not.toContain(LINE_NOT_FOUND);
    expect(s.commits).toHaveLength(1);
    expect(s.creates).toHaveLength(1);
    expect(ft.waiting()).toHaveLength(1);
  });
});
