/**
 * The gateway's shard-funding step (Kenning's decision 42; the step after check 13): which orders it applies to, what each answer of `assess` does, the move
 * outside the turn and the whole gateway run again, the one move an order gets, the stops that win over funding's words, an `assess` that can't
 * be read, the order's turn being free, the audit row, and where the step sits among the checks. `funding` is a stand-in
 * of the shape the gateway uses; the real one is tested in funding/.
 */
import { describe, expect, it, vi } from 'vitest';
import { parseExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome, OrderRequest } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { AuditInput, CommittedOrder, OrderCommitInput, OrderCommitResult, OrderStepInput } from '../ledger/types';
import { createGateway, FUNDING_MOVE_DEADLINE_MS, READ_DEADLINE_MS, type GatewayOptions, type GatewayRefusal } from './gateway';

const NOW = 1_800_000_000_000;
const DATE = '2026-11-23';
const MONO0 = 1_000;
const MULTIPLIER = parseExactDecimal('0.07')!;

type F = NonNullable<GatewayOptions['funding']>;
type Assess = Awaited<ReturnType<F['assess']>>;
type Move = Awaited<ReturnType<F['moveFor']>>;

const WORDS = ['funding-off', 'funding-paused', 'funding-unreadable', 'funding-limit', 'funding-source', 'funding-refused', 'funding-timeout', 'funding-unknown', 'funding-short'] as const;

const placedOutcome = (orderId: string): CreateOutcome => ({ kind: 'placed', orderId, fillCount: 0, remainingCount: 100, tsMs: NOW });

/** A resting order: buy YES at 49 cents (a bid), 1 contract. */
const intent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 4900, count: 100, ...over });
/** An immediate close: sell YES at 49 cents. */
const closeIntent = (): Record<string, unknown> => ({ ticker: 'KXTEST-1', side: 'yes', action: 'sell', price: 4900, count: 100, close: true });

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;
const LINE_WAITS = 'gateway: an order waits for cash to be moved to its shard';
const LINE_MOVED = 'gateway: cash was moved for an order; it is checked again';
const LINE_PLACED = 'gateway: an order was placed';

/** The maximum cost and fee (micro-dollars) the gateway works out for `intent()` with its 7% fee multiplier: the figure the funding step must ask for. */
const NEED_MICRO = 501_325;

const OPEN_STATES = ['committed', 'unknown', 'accepted', 'cancel-asked'];

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((r) => setImmediate(r));
};

/** The answers a stand-in gives in turn, the last one for every call after. */
const seq = <T>(...answers: T[]): (() => Promise<T>) => {
  let i = 0;
  return async () => answers[Math.min(i++, answers.length - 1)]!;
};

function fakeFunding(assessAnswers: Assess[] = [{ kind: 'enough' }], moveAnswers: Move[] = [{ kind: 'moved' }]) {
  const assess = vi.fn<F['assess']>(seq(...assessAnswers));
  const moveFor = vi.fn<F['moveFor']>(seq(...moveAnswers));
  return { assess, moveFor, funding: { assess, moveFor } as F };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type Overrides = Partial<GatewayOptions>;

function setup(overrides: Overrides = {}, over: { exchangeIndex?: number } = {}) {
  const s = {
    nowMs: NOW,
    mono: MONO0,
    keys: 0,
    marketReads: 0,
    restingReads: 0,
    bestBid: 4800 as number | null,
    bestAsk: 5100 as number | null,
    latched: false,
    locked: false,
    productionOn: true,
    tripped: false,
    positions: {} as Record<string, number>,
    creates: [] as { request: OrderRequest; mayStillSend: boolean | undefined }[],
    queue: [] as CreateOutcome[],
    commits: [] as OrderCommitInput[],
    steps: [] as OrderStepInput[][],
    audits: [] as AuditInput[],
    logs: [] as string[],
    orders: new Map<string, CommittedOrder>(),
    timers: [] as { fn: () => void; ms: number; cleared: boolean; fired: boolean }[],
  };
  const options: GatewayOptions = {
    environment: 'production',
    productionOrdersOn: () => s.productionOn,
    synthetic: false,
    orders: {
      getOrders: async (q) => {
        if (q.status === 'resting') s.restingReads += 1;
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
    latch: { isLatched: () => s.latched, onChange: () => () => undefined },
    tradingLocked: () => s.locked,
    groups: { orderGroupId: () => (s.tripped ? undefined : 'GRP1'), onOrderRefused: () => undefined, isTripped: () => s.tripped },
    ledger: {
      isReady: () => true,
      commitOrder: async (input): Promise<OrderCommitResult> => {
        s.commits.push(input);
        const kept = s.orders.get(input.orderKey);
        if (kept === undefined) {
          s.orders.set(input.orderKey, { ...input, committedAtMs: input.atMs, state: 'committed', stateAtMs: input.atMs, countedCost: input.maxCost, countedFee: input.maxFee, largestPaid: input.yesPrice, largestCount: input.count });
          return 'committed';
        }
        return 'repeat';
      },
      dayCost: async () => 0,
      latestLocalDate: async () => undefined,
      getOrder: async (key) => s.orders.get(key),
      openOrders: async () => [...s.orders.values()].filter((c) => OPEN_STATES.includes(c.state)),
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
    book: () => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: s.bestBid, bestAsk: s.bestAsk }),
    market: async (ticker) => {
      s.marketReads += 1;
      return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: over.exchangeIndex ?? 2, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }] } as unknown as Market;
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
    audit: (row) => void s.audits.push(row),
    now: () => s.nowMs,
    alarmNow: () => s.mono,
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
    ...overrides,
  };
  return { s, gateway: createGateway(options) };
}

type Harness = ReturnType<typeof setup>;

/** A refusal with nothing committed or sent. */
async function expectRefused(h: Harness, raw: unknown, reason: GatewayRefusal): Promise<void> {
  expect(await h.gateway.place(raw)).toEqual({ kind: 'refused', reason });
  expect(h.s.logs).toContain(refusedLine(reason));
  expect(h.s.creates).toEqual([]);
  expect(h.s.commits).toEqual([]);
}

/** The ways an order's own stops are set (each one the gateway reads fresh), and the reason each gives. */
const STOPS: { name: string; set: (h: Harness) => void; reason: GatewayRefusal; later?: GatewayRefusal }[] = [
  { name: 'the latch', set: (h) => void (h.s.latched = true), reason: 'latched' },
  { name: 'the trading lock', set: (h) => void (h.s.locked = true), reason: 'locked' },
  { name: "the owner's production setting", set: (h) => void (h.s.productionOn = false), reason: 'production-off' },
  { name: 'a tripped group', set: (h) => void (h.s.tripped = true), reason: 'group-tripped', later: 'no-order-group' },
  { name: 'the gateway stopping', set: (h) => h.gateway.stop(), reason: 'stopped' },
];

describe('where the step applies', () => {
  it('without the funding option nothing changes: one order goes through, its log is the old one', async () => {
    const h = setup();
    expect(await h.gateway.place(intent())).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.logs).toEqual([LINE_PLACED]);
  });

  it('an immediate close never calls assess or moveFor', async () => {
    const f = fakeFunding([{ kind: 'short' }]);
    const h = setup({ funding: f.funding });
    h.s.positions = { 'KXTEST-1': 200 };
    h.s.bestBid = 4900;
    h.s.bestAsk = 5100;
    expect(await h.gateway.place(closeIntent())).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    expect(f.assess).not.toHaveBeenCalled();
    expect(f.moveFor).not.toHaveBeenCalled();
  });

  it("a closing-only order never calls assess or moveFor (the owner's decision of 2026-11-23)", async () => {
    const f = fakeFunding([{ kind: 'short' }]);
    const h = setup({ funding: f.funding });
    h.s.positions = { 'KXTEST-1': -200 };
    expect(await h.gateway.place(intent({ closingOnly: true }))).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    expect(f.assess).not.toHaveBeenCalled();
    expect(f.moveFor).not.toHaveBeenCalled();
    // the same order without the flag is a new order: the step applies
    const g = fakeFunding([{ kind: 'enough' }]);
    const h2 = setup({ funding: g.funding });
    h2.s.positions = { 'KXTEST-1': -200 };
    expect(await h2.gateway.place(intent())).toMatchObject({ kind: 'placed' });
    expect(g.assess).toHaveBeenCalledTimes(1);
  });

  it('a resend never calls assess or moveFor', async () => {
    const f = fakeFunding();
    const h = setup({ funding: f.funding });
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(intent())).toMatchObject({ kind: 'unknown', orderKey: 'key-1' });
    expect(f.assess).toHaveBeenCalledTimes(1);
    // the lookup finds nothing on Kalshi and resends the stored order: by the same checks, without the funding step
    const waiting = h.s.timers.filter((t) => !t.cleared && !t.fired);
    expect(waiting.length).toBeGreaterThan(0);
    waiting[0]!.fired = true;
    waiting[0]!.fn();
    await flush();
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]!.request.clientOrderId).toBe('key-1');
    expect(f.assess).toHaveBeenCalledTimes(1);
    expect(f.moveFor).not.toHaveBeenCalled();
  });

  it.each([0, 2, 3])('assess is asked for the market\'s exchange index (%i), the order\'s account and its maximum cost and fee', async (index) => {
    const f = fakeFunding();
    const h = setup({ funding: f.funding, account: () => 7 }, { exchangeIndex: index });
    expect(await h.gateway.place(intent())).toMatchObject({ kind: 'placed' });
    expect(f.assess).toHaveBeenCalledTimes(1);
    const c = h.s.commits[0]!;
    expect(c.maxCost).toBeGreaterThan(0);
    expect(c.maxFee).toBeGreaterThan(0);
    expect(f.assess).toHaveBeenCalledWith({ exchangeIndex: index, account: 7, needMicro: c.maxCost + c.maxFee });
  });
});

describe('what each answer does', () => {
  it.each(['skip', 'enough'] as const)("'%s' goes on: the order is committed and sent, no move", async (kind) => {
    const f = fakeFunding([{ kind }]);
    const h = setup({ funding: f.funding });
    expect(await h.gateway.place(intent())).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(f.assess).toHaveBeenCalledTimes(1);
    expect(f.moveFor).not.toHaveBeenCalled();
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.logs).toEqual([LINE_PLACED]);
  });

  it.each(WORDS)("'refused' (%s) refuses its reason: nothing committed or sent, no move", async (reason) => {
    const f = fakeFunding([{ kind: 'refused', reason }]);
    const h = setup({ funding: f.funding });
    await expectRefused(h, intent(), reason);
    expect(f.assess).toHaveBeenCalledTimes(1);
    expect(f.moveFor).not.toHaveBeenCalled();
    expect(h.s.marketReads).toBe(1);
  });

  it("'short' has the cash moved once, outside the turn, for the order's maximum cost and fee; then the whole gateway runs again and the order is committed and sent", async () => {
    const f = fakeFunding([{ kind: 'short' }, { kind: 'enough' }]);
    const h = setup({ funding: f.funding, account: () => 7 }, { exchangeIndex: 3 });
    h.s.mono = 5_555;
    expect(await h.gateway.place(intent())).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(f.moveFor).toHaveBeenCalledTimes(1);
    const c = h.s.commits[0]!;
    expect(f.moveFor).toHaveBeenCalledWith({ exchangeIndex: 3, account: 7, needMicro: c.maxCost + c.maxFee, startedMono: 5_555 });
    expect(f.assess).toHaveBeenCalledTimes(2);
    expect(f.assess).toHaveBeenNthCalledWith(2, { exchangeIndex: 3, account: 7, needMicro: c.maxCost + c.maxFee });
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.logs).toEqual([LINE_WAITS, LINE_MOVED, LINE_PLACED]);
    // one move before anything was committed
    expect(h.s.keys).toBe(1);
  });

  it('after the move the reads are made again (the market and the account\'s resting orders), and so is every check', async () => {
    const f = fakeFunding([{ kind: 'short' }, { kind: 'enough' }]);
    const h = setup({ funding: f.funding });
    await h.gateway.place(intent());
    expect(h.s.marketReads).toBe(2);
    expect(h.s.restingReads).toBe(4); // the account's list and the event's, a pass each
    // a book that moved while the cash moved: the order would now cross, and is refused by check 13 of the second pass, nothing committed
    const g = fakeFunding([{ kind: 'short' }, { kind: 'enough' }]);
    const h2 = setup({ funding: g.funding });
    g.moveFor.mockImplementation(async () => {
      h2.s.bestAsk = 4900;
      return { kind: 'moved' };
    });
    await expectRefused(h2, intent(), 'would-cross');
    expect(g.moveFor).toHaveBeenCalledTimes(1);
    expect(g.assess).toHaveBeenCalledTimes(1);
    expect(h2.s.marketReads).toBe(2);
  });

  it("a 'short' for an order of known figures asks for exactly its cost and fee", async () => {
    const f = fakeFunding([{ kind: 'short' }, { kind: 'enough' }]);
    const h = setup({ funding: f.funding });
    await h.gateway.place(intent({ count: 100 }));
    expect(f.moveFor.mock.calls[0]![0].needMicro).toBe(NEED_MICRO);
    expect(h.s.commits[0]!.maxCost + h.s.commits[0]!.maxFee).toBe(NEED_MICRO);
  });

  it("a stop set while the first pass's assess answers 'short' refuses its word, and moveFor is never called", async () => {
    for (const stop of STOPS) {
      const f = fakeFunding();
      const h = setup({ funding: f.funding });
      f.assess.mockImplementation(async () => {
        stop.set(h);
        return { kind: 'short' };
      });
      await expectRefused(h, intent(), stop.reason);
      expect(f.moveFor).not.toHaveBeenCalled();
    }
  });

  it("a second 'short' (the funded pass) is funding-short and never a second move", async () => {
    const f = fakeFunding([{ kind: 'short' }]);
    const h = setup({ funding: f.funding });
    await expectRefused(h, intent(), 'funding-short');
    expect(f.moveFor).toHaveBeenCalledTimes(1);
    expect(f.assess).toHaveBeenCalledTimes(2);
    expect(h.s.logs).toEqual([LINE_WAITS, LINE_MOVED, refusedLine('funding-short')]);
  });

  it.each(WORDS)("a moveFor refusal (%s) refuses its reason: no second pass, nothing committed", async (reason) => {
    const f = fakeFunding([{ kind: 'short' }], [{ kind: 'refused', reason }]);
    const h = setup({ funding: f.funding });
    await expectRefused(h, intent(), reason);
    expect(f.moveFor).toHaveBeenCalledTimes(1);
    expect(f.assess).toHaveBeenCalledTimes(1);
    expect(h.s.marketReads).toBe(1);
    expect(h.s.logs).toEqual([LINE_WAITS, refusedLine(reason)]);
  });

  it('a moveFor that throws, and an answer that is none of its two, is funding-unknown (the move may have been made); a clock that throws is funding-unreadable', async () => {
    const f = fakeFunding([{ kind: 'short' }]);
    f.moveFor.mockRejectedValue(new Error('boom'));
    await expectRefused(setup({ funding: f.funding }), intent(), 'funding-unknown');
    const g = fakeFunding([{ kind: 'short' }]);
    g.moveFor.mockResolvedValue({ kind: 'maybe' } as never);
    await expectRefused(setup({ funding: g.funding }), intent(), 'funding-unknown');
    const k = fakeFunding([{ kind: 'short' }]);
    await expectRefused(
      setup({
        funding: k.funding,
        alarmNow: (() => {
          let calls = 0;
          return () => {
            calls += 1;
            // the error alarm's and the checks' reads of the steady clock answer; the one that stamps the wait throws
            if (k.assess.mock.calls.length > 0) throw new Error('clock');
            return MONO0 + calls;
          };
        })(),
      }),
      intent(),
      'funding-unreadable',
    );
    expect(k.moveFor).not.toHaveBeenCalled();
  });

  it('a clock that answers a number that is not finite is funding-unreadable, with no move', async () => {
    const f = fakeFunding([{ kind: 'short' }]);
    const h = setup({
      funding: f.funding,
      alarmNow: () => (f.assess.mock.calls.length > 0 ? Number.NaN : MONO0),
    });
    await expectRefused(h, intent(), 'funding-unreadable');
    expect(f.moveFor).not.toHaveBeenCalled();
  });

  it.each([
    ['a refusal naming no funding word', { kind: 'refused', reason: 'daily-cap' }],
    ['a refusal naming nothing', { kind: 'refused' }],
    ['a non-object', 'moved'],
    ['nothing', undefined],
  ])('moveFor answering %s is funding-unknown, with no second pass', async (_name, answer) => {
    const f = fakeFunding([{ kind: 'short' }]);
    f.moveFor.mockResolvedValue(answer as never);
    await expectRefused(setup({ funding: f.funding }), intent(), 'funding-unknown');
    expect(f.assess).toHaveBeenCalledTimes(1);
  });

  it('a moveFor that does not answer within its 90 s is funding-unknown, and its late moved is ignored', async () => {
    const f = fakeFunding([{ kind: 'short' }, { kind: 'enough' }]);
    const never = deferred<Move>();
    f.moveFor.mockReturnValue(never.promise);
    const timers: { fn: () => void; ms: number; cleared: boolean; fired: boolean }[] = [];
    const h = setup({
      funding: f.funding,
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false, fired: false };
        timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        (t as { cleared: boolean }).cleared = true;
      },
    });
    const placing = h.gateway.place(intent());
    await flush();
    const waiting = timers.filter((t) => !t.cleared && !t.fired);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.ms).toBe(FUNDING_MOVE_DEADLINE_MS);
    expect(FUNDING_MOVE_DEADLINE_MS).toBe(90_000);
    waiting[0]!.fired = true;
    waiting[0]!.fn();
    expect(await placing).toEqual({ kind: 'refused', reason: 'funding-unknown' });
    never.resolve({ kind: 'moved' });
    await flush();
    expect(f.assess).toHaveBeenCalledTimes(1);
    expect(h.s.commits).toEqual([]);
    expect(h.s.creates).toEqual([]);
  });
});

describe('a key held for cancels only, and two stops at once', () => {
  it('a key that turned cancels-only while the cash was read is cancels-only, not the funding word', async () => {
    let allowed = true;
    const f = fakeFunding();
    const h = setup({ funding: f.funding, ordersAllowed: () => allowed });
    f.assess.mockImplementation(async () => {
      allowed = false;
      return { kind: 'refused', reason: 'funding-limit' };
    });
    await expectRefused(h, intent(), 'cancels-only');
  });

  it('cancels-only comes after production-off and before a tripped group', async () => {
    let allowed = true;
    const f = fakeFunding();
    const h = setup({ funding: f.funding, ordersAllowed: () => allowed });
    f.assess.mockImplementation(async () => {
      allowed = false;
      h.s.productionOn = false;
      h.s.tripped = true;
      return { kind: 'refused', reason: 'funding-limit' };
    });
    await expectRefused(h, intent(), 'production-off');
    let allowed2 = true;
    const g = fakeFunding();
    const h2 = setup({ funding: g.funding, ordersAllowed: () => allowed2 });
    g.assess.mockImplementation(async () => {
      allowed2 = false;
      h2.s.tripped = true;
      return { kind: 'refused', reason: 'funding-limit' };
    });
    await expectRefused(h2, intent(), 'cancels-only');
  });

  it('two stops set at once give the first in the order stopped, latched, locked, production-off, group-tripped', async () => {
    const pairs: [(h: Harness) => void, GatewayRefusal][] = [
      [
        (h) => {
          h.gateway.stop();
          h.s.latched = true;
        },
        'stopped',
      ],
      [
        (h) => {
          h.s.latched = true;
          h.s.locked = true;
        },
        'latched',
      ],
      [
        (h) => {
          h.s.locked = true;
          h.s.productionOn = false;
        },
        'locked',
      ],
      [
        (h) => {
          h.s.productionOn = false;
          h.s.tripped = true;
        },
        'production-off',
      ],
    ];
    for (const [set, reason] of pairs) {
      const f = fakeFunding();
      const h = setup({ funding: f.funding });
      f.assess.mockImplementation(async () => {
        set(h);
        return { kind: 'refused', reason: 'funding-limit' };
      });
      await expectRefused(h, intent(), reason);
    }
  });
});

describe("the stops win over funding's words", () => {
  describe.each(STOPS)('$name set while the cash is read, moved or waited for', (stop) => {
    it(`an assess refusal reports ${stop.reason}, not the funding word`, async () => {
      const f = fakeFunding();
      const h = setup({ funding: f.funding });
      f.assess.mockImplementation(async () => {
        stop.set(h);
        return { kind: 'refused', reason: 'funding-limit' };
      });
      await expectRefused(h, intent(), stop.reason);
    });

    it(`an assess that can't be read reports ${stop.reason}`, async () => {
      const f = fakeFunding();
      const h = setup({ funding: f.funding });
      f.assess.mockImplementation(async () => {
        stop.set(h);
        throw new Error('down');
      });
      await expectRefused(h, intent(), stop.reason);
    });

    it(`a funded pass's 'short' reports ${stop.reason}`, async () => {
      const f = fakeFunding();
      const h = setup({ funding: f.funding });
      f.assess.mockImplementationOnce(async () => ({ kind: 'short' }));
      f.assess.mockImplementationOnce(async () => {
        stop.set(h);
        return { kind: 'short' };
      });
      await expectRefused(h, intent(), stop.reason);
      expect(f.moveFor).toHaveBeenCalledTimes(1);
    });

    it(`a moveFor refusal reports ${stop.reason}`, async () => {
      const f = fakeFunding([{ kind: 'short' }], [{ kind: 'refused', reason: 'funding-timeout' }]);
      const h = setup({ funding: f.funding });
      f.moveFor.mockImplementation(async () => {
        stop.set(h);
        return { kind: 'refused', reason: 'funding-timeout' };
      });
      await expectRefused(h, intent(), stop.reason);
    });

    it(`set during the wait, the order is refused ${stop.later ?? stop.reason} even when the move was made: nothing committed or sent`, async () => {
      const f = fakeFunding([{ kind: 'short' }, { kind: 'enough' }]);
      const h = setup({ funding: f.funding });
      f.moveFor.mockImplementation(async () => {
        stop.set(h);
        return { kind: 'moved' };
      });
      await expectRefused(h, intent(), stop.later ?? stop.reason);
      expect(f.moveFor).toHaveBeenCalledTimes(1);
    });
  });
});

describe('an assess that cannot be read', () => {
  it('a throw is funding-unreadable', async () => {
    const f = fakeFunding();
    f.assess.mockRejectedValue(new Error('down'));
    const h = setup({ funding: f.funding });
    await expectRefused(h, intent(), 'funding-unreadable');
    expect(f.moveFor).not.toHaveBeenCalled();
  });

  it('a synchronous throw is funding-unreadable', async () => {
    const f = fakeFunding();
    f.assess.mockImplementation(() => {
      throw new Error('down');
    });
    await expectRefused(setup({ funding: f.funding }), intent(), 'funding-unreadable');
  });

  it('an answer that is none of its four is funding-unreadable', async () => {
    for (const answer of [undefined, null, 'enough', {}, { kind: 'maybe' }, { kind: 'refused' }, { kind: 'refused', reason: 'nonsense' }]) {
      const f = fakeFunding();
      f.assess.mockResolvedValue(answer as never);
      await expectRefused(setup({ funding: f.funding }), intent(), 'funding-unreadable');
    }
  });

  it('one that does not answer within the read deadline is funding-unreadable, and its late answer is ignored', async () => {
    const f = fakeFunding();
    const never = deferred<Assess>();
    f.assess.mockReturnValue(never.promise);
    const timers: { fn: () => void; ms: number; cleared: boolean; fired: boolean }[] = [];
    const h = setup({
      funding: f.funding,
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false, fired: false };
        timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        (t as { cleared: boolean }).cleared = true;
      },
    });
    const placing = h.gateway.place(intent());
    await flush();
    const waiting = timers.filter((t) => !t.cleared && !t.fired);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.ms).toBe(READ_DEADLINE_MS);
    waiting[0]!.fired = true;
    waiting[0]!.fn();
    expect(await placing).toEqual({ kind: 'refused', reason: 'funding-unreadable' });
    never.resolve({ kind: 'enough' });
    await flush();
    expect(h.s.commits).toEqual([]);
    expect(h.s.creates).toEqual([]);
  });
});

describe('the turn is free while an order waits for its move', () => {
  it('another order is checked, committed and sent while the first waits; the first then goes on', async () => {
    const wait = deferred<Move>();
    const f = fakeFunding([{ kind: 'short' }, { kind: 'enough' }, { kind: 'enough' }]);
    f.moveFor.mockReturnValue(wait.promise);
    const h = setup({ funding: f.funding });
    const first = h.gateway.place(intent());
    await flush();
    expect(f.moveFor).toHaveBeenCalledTimes(1);
    expect(h.s.commits).toEqual([]);
    // a second order, not held by the first
    const second = await h.gateway.place(intent({ price: 4700 }));
    expect(second).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    expect(h.s.commits).toHaveLength(1);
    wait.resolve({ kind: 'moved' });
    expect(await first).toMatchObject({ kind: 'placed', orderKey: 'key-2' });
    expect(h.s.commits).toHaveLength(2);
    expect(h.s.commits.map((c) => c.yesPrice)).toEqual([4700, 4900]);
  });
});

describe('the audit row', () => {
  it.each([...WORDS])('a refusal with %s is its code', async (reason) => {
    const f = fakeFunding([{ kind: 'refused', reason }]);
    const h = setup({ funding: f.funding });
    await h.gateway.place(intent());
    expect(h.s.audits).toHaveLength(1);
    expect(h.s.audits[0]).toMatchObject({ kind: 'intent', ticker: 'KXTEST-1', outcome: 'refused', code: reason });
  });

  it("funding-short after the move is its code too, and a stop's own word is the code when a stop was set", async () => {
    const f = fakeFunding([{ kind: 'short' }]);
    const h = setup({ funding: f.funding });
    await h.gateway.place(intent());
    expect(h.s.audits[0]).toMatchObject({ outcome: 'refused', code: 'funding-short' });
    const g = fakeFunding([{ kind: 'refused', reason: 'funding-limit' }]);
    const h2 = setup({ funding: g.funding });
    h2.s.latched = false;
    g.assess.mockImplementation(async () => {
      h2.s.latched = true;
      return { kind: 'refused', reason: 'funding-limit' };
    });
    await h2.gateway.place(intent());
    expect(h2.s.audits[0]).toMatchObject({ outcome: 'refused', code: 'latched' });
  });
});

describe('where the step sits among the checks', () => {
  it('after check 13: an order that would cross is would-cross, and assess is never called', async () => {
    const f = fakeFunding([{ kind: 'short' }]);
    const h = setup({ funding: f.funding });
    h.s.bestAsk = 4900;
    await expectRefused(h, intent(), 'would-cross');
    expect(f.assess).not.toHaveBeenCalled();
    expect(f.moveFor).not.toHaveBeenCalled();
  });

  it('after the slippage limit (11) and the identical-order rule (12): neither calls assess', async () => {
    const f = fakeFunding();
    const h = setup({ funding: f.funding });
    // a take 4 ticks over the best ask of 51, one past its slippage limit (book 4800 / 5100)
    await expectRefused(h, intent({ price: 5500, take: true }), 'slippage');
    expect(f.assess).not.toHaveBeenCalled();
    const g = fakeFunding();
    const h2 = setup({ funding: g.funding });
    expect(await h2.gateway.place(intent())).toMatchObject({ kind: 'placed' });
    expect(await h2.gateway.place(intent())).toEqual({ kind: 'refused', reason: 'identical' });
    expect(g.assess).toHaveBeenCalledTimes(1);
  });

  it('before the last look: a stop set while assess reads is seen by it even when the answer is enough', async () => {
    for (const stop of STOPS.filter((x) => x.reason !== 'stopped')) {
      const f = fakeFunding();
      const h = setup({ funding: f.funding });
      f.assess.mockImplementation(async () => {
        stop.set(h);
        return { kind: 'enough' };
      });
      await expectRefused(h, intent(), stop.later ?? stop.reason);
      expect(f.assess).toHaveBeenCalledTimes(1);
    }
  });

  it('an order refused by an earlier check never reaches assess (no market on the shard, an unreadable market)', async () => {
    const f = fakeFunding();
    const h = setup({ funding: f.funding, market: async () => Promise.reject(new Error('down')) });
    await expectRefused(h, intent(), 'market-unreadable');
    expect(f.assess).not.toHaveBeenCalled();
  });
});
