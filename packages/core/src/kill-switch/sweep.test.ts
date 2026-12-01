// The kill switch's sweep, step 9d-ii, KaDesk's decision 45 points 5 and 6; decision 43 (a press, not a latch).
import { describe, expect, it, vi } from 'vitest';
import type {
  BatchCancelEntry,
  BatchCancelOutcome,
  BatchCancelResult,
  KalshiOrder,
  OrderClient,
  OrderRead,
  OrdersRead,
} from '../kalshi/orders';
import type { CommittedOrder, OrderStepInput } from '../ledger/types';
import {
  createSweep,
  QUIT_WAIT_MS,
  SWEEP_CAUGHT_UP_MARGIN_MS,
  SWEEP_PAGES,
  SWEEP_RETRY_CAP_MS,
  SWEEP_RETRY_FIRST_MS,
  type Sweep,
} from './sweep';

interface Timer {
  fn: () => void;
  ms: number;
  cleared: boolean;
  fired: boolean;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const isDeferred = <T>(v: unknown): v is Deferred<T> => typeof v === 'object' && v !== null && 'promise' in v;

/** Lets every pending promise continuation run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 300; i++) await Promise.resolve();
}

const ord = (orderId: string, clientOrderId: string, ticker = 'T', status = 'resting', orderGroupId?: string): KalshiOrder =>
  ({ orderId, clientOrderId, ticker, status, ...(orderGroupId === undefined ? {} : { orderGroupId }) }) as unknown as KalshiOrder;
const page = (orders: KalshiOrder[], cursor = '', skipped = 0): OrdersRead => ({ kind: 'ok', orders, cursor, skipped }) as unknown as OrdersRead;
const failedPage = (): OrdersRead => ({ kind: 'failed', code: 'http-500' }) as unknown as OrdersRead;
const held = (o: { key: string; id?: string; ticker?: string; state?: string; source?: string; subaccount?: number }): CommittedOrder =>
  ({
    orderKey: o.key,
    source: o.source ?? 'improvedbroccoli',
    orderId: o.id,
    ticker: o.ticker ?? 'T',
    state: o.state ?? 'accepted',
    ...(o.subaccount === undefined ? {} : { subaccount: o.subaccount }),
  }) as unknown as CommittedOrder;

type ResultKind = BatchCancelResult['kind'];
const resultOf = (orderId: string, kind: ResultKind): BatchCancelResult => {
  if (kind === 'canceled') return { orderId, kind, reducedBy: 100 };
  if (kind === 'refused') return { orderId, kind, code: 'invalid_parameters' };
  return { orderId, kind };
};
const done = (results: BatchCancelResult[]): BatchCancelOutcome => ({ kind: 'done', results });
const allCanceled = (entries: BatchCancelEntry[]): BatchCancelOutcome => done(entries.map((e) => resultOf(e.orderId, 'canceled')));
/** A batch answer giving each order the result the map names (canceled when it isn't named). */
const by =
  (map: Record<string, ResultKind>) =>
  (entries: BatchCancelEntry[]): BatchCancelOutcome =>
    done(entries.map((e) => resultOf(e.orderId, map[e.orderId] ?? 'canceled')));
const readOf = (order: KalshiOrder): OrderRead => ({ kind: 'ok', order });

type PageStep = OrdersRead | 'reject' | Deferred<OrdersRead>;
type BatchStep = BatchCancelOutcome | 'reject' | 'sync-throw' | Deferred<BatchCancelOutcome> | ((entries: BatchCancelEntry[]) => BatchCancelOutcome);

interface SetupOptions {
  open?: CommittedOrder[] | 'reject' | 'sync-throw' | Deferred<CommittedOrder[]>;
  pages?: PageStep[];
  batches?: BatchStep[];
  reads?: Record<string, OrderRead | 'reject'>;
  /** The store's rows by key, for `ledger.getOrder` (a key not named has no row). */
  rows?: Record<string, CommittedOrder | 'reject'>;
  /** The order groups main holds (default none); 'throw' makes `groupIds()` throw. */
  groups?: string[] | 'throw';
  /** The trading account `account()` gives (default undefined: every subaccount is read); 'throw' makes it throw; any other value is passed as it is. */
  account?: unknown;
  ts?: number | 'reject' | 'sync-throw';
  offset?: number | undefined;
  size?: number;
  stopping?: boolean;
  throwLog?: boolean;
  throwSetTimer?: boolean;
  throwRecord?: boolean;
  throwOffset?: boolean;
  throwSize?: boolean;
  throwStopping?: boolean;
}

const DONE = "kill switch: sweep: nothing of improvedbroccoli's rests";
const ROUND = (n: number, m: number, s: number, k = 0): string =>
  `kill switch: sweep: ${n} of improvedbroccoli's orders cancelled, ${m} still to cancel or check${k > 0 ? ` (${k} not found on Kalshi)` : ''}; again in ${s} s`;
const WAITING = (s: number): string => `kill switch: sweep: nothing left to cancel; waiting for Kalshi's lists to catch up; again in ${s} s`;
const ROUND_LINE =/^kill switch: sweep: \d+ of improvedbroccoli's orders cancelled, \d+ still to cancel or check( \(\d+ not found on Kalshi\))?; again in \d+ s$/;
const PRESS_ENDED = 'kill switch: sweep: the press ended, so the sweep stopped';
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

const START_MS = 10_000;
const CAUGHT_UP_TS = START_MS + SWEEP_CAUGHT_UP_MARGIN_MS;

function setup(opts: SetupOptions = {}) {
  const st = {
    open: opts.open ?? ([] as CommittedOrder[] | 'reject' | 'sync-throw' | Deferred<CommittedOrder[]>),
    ts: opts.ts ?? CAUGHT_UP_TS,
    offset: 'offset' in opts ? opts.offset : 0,
    size: opts.size ?? 100,
    stopping: opts.stopping ?? true,
    nowMs: START_MS,
    account: opts.account,
    /** What onDone does after it is recorded (a test sets it). */
    onDone: undefined as ((startedAtMs: number) => void) | undefined,
  };
  /** Each onDone call: its start time, and whether the sweep had ended when it came. */
  const dones: { startedAtMs: number; sweeping: boolean; current: boolean }[] = [];
  const pages: PageStep[] = [...(opts.pages ?? [])];
  const batches: BatchStep[] = [...(opts.batches ?? [])];
  const listCalls: unknown[] = [];
  const batchCalls: { entries: BatchCancelEntry[]; priority: unknown }[] = [];
  const readCalls: string[] = [];
  const steps: OrderStepInput[] = [];
  const lines: string[] = [];
  const timers: Timer[] = [];

  const openOrders = vi.fn((): Promise<CommittedOrder[]> => {
    const open = st.open;
    if (open === 'sync-throw') throw new Error('sync boom');
    if (open === 'reject') return Promise.reject(new Error('boom'));
    if (isDeferred<CommittedOrder[]>(open)) return open.promise;
    return Promise.resolve(open);
  });
  const getOrders = vi.fn((q: unknown): Promise<OrdersRead> => {
    listCalls.push(q);
    const step = pages.shift() ?? page([]);
    if (step === 'reject') return Promise.reject(new Error('boom'));
    if (isDeferred<OrdersRead>(step)) return step.promise;
    return Promise.resolve(step);
  });
  const batchCancel = vi.fn((entries: BatchCancelEntry[], priority?: unknown): Promise<BatchCancelOutcome> => {
    batchCalls.push({ entries: [...entries], priority });
    const step = batches.shift() ?? allCanceled;
    if (step === 'sync-throw') throw new Error('sync boom');
    if (step === 'reject') return Promise.reject(new Error('boom'));
    if (typeof step === 'function') return Promise.resolve(step(entries));
    if (isDeferred<BatchCancelOutcome>(step)) return step.promise;
    return Promise.resolve(step);
  });
  const getOrder = vi.fn((id: string): Promise<OrderRead> => {
    readCalls.push(id);
    const r = opts.reads?.[id] ?? ({ kind: 'not-found' } as OrderRead);
    if (r === 'reject') return Promise.reject(new Error('boom'));
    return Promise.resolve(r);
  });
  const ledgerReads: string[] = [];
  const ledgerGetOrder = vi.fn((key: string): Promise<CommittedOrder | undefined> => {
    ledgerReads.push(key);
    const r = opts.rows?.[key];
    if (r === 'reject') return Promise.reject(new Error('boom'));
    return Promise.resolve(r);
  });
  const record = vi.fn((s: readonly OrderStepInput[]): void => {
    if (opts.throwRecord) throw new Error('record boom');
    steps.push(...s);
  });
  const userDataTimestamp = vi.fn((): Promise<number> => {
    if (st.ts === 'sync-throw') throw new Error('sync boom');
    if (st.ts === 'reject') return Promise.reject(new Error('boom'));
    return Promise.resolve(st.ts);
  });
  const clearTimer = vi.fn((t: unknown): void => {
    (t as Timer).cleared = true;
  });
  const sweep: Sweep = createSweep({
    orders: { batchCancel, getOrder, getOrders } as unknown as Pick<OrderClient, 'batchCancel' | 'getOrder' | 'getOrders'>,
    ledger: { openOrders, getOrder: ledgerGetOrder },
    groupIds: () => {
      if (opts.groups === 'throw') throw new Error('groups boom');
      return opts.groups ?? [];
    },
    account: () => {
      if (st.account === 'throw') throw new Error('account boom');
      return st.account as number | undefined;
    },
    record,
    userDataTimestamp,
    offsetMs: () => {
      if (opts.throwOffset) throw new Error('offset boom');
      return st.offset;
    },
    batchSize: () => {
      if (opts.throwSize) throw new Error('size boom');
      return st.size;
    },
    stopping: () => {
      if (opts.throwStopping) throw new Error('stopping boom');
      return st.stopping;
    },
    onDone: (startedAtMs) => {
      dones.push({ startedAtMs, sweeping: sweep.sweeping(), current: sweep.current() !== undefined });
      st.onDone?.(startedAtMs);
    },
    log: (line) => {
      lines.push(line);
      if (opts.throwLog) throw new Error('log boom');
    },
    now: () => st.nowMs,
    setTimer: (fn, ms) => {
      if (opts.throwSetTimer) throw new Error('setTimer boom');
      const t: Timer = { fn, ms, cleared: false, fired: false };
      timers.push(t);
      return t;
    },
    clearTimer,
  });
  const pending = (): Timer[] => timers.filter((t) => !t.fired && !t.cleared);
  const fire = async (i = timers.length - 1): Promise<void> => {
    const t = timers[i];
    if (t === undefined) throw new Error('no timer to fire');
    t.fired = true;
    t.fn();
    await flush();
  };
  /** Starts a sweep and lets its first round run. */
  const run = async (): Promise<void> => {
    sweep.start();
    await flush();
  };
  const entryIds = (call = 0): string[] => (batchCalls[call]?.entries ?? []).map((e) => e.orderId).sort();
  return { st, sweep, openOrders, getOrders, batchCancel, getOrder, ledgerGetOrder, ledgerReads, record, userDataTimestamp, clearTimer, listCalls, batchCalls, readCalls, steps, lines, timers, pending, fire, run, entryIds, dones };
}

const unlisted = (n: string): CommittedOrder => held({ key: `k${n}`, id: `O${n}`, ticker: `T${n}` });

describe('the constants', () => {
  it('are KaDesk\'s decision 45 and the spec', () => {
    expect(SWEEP_RETRY_FIRST_MS).toBe(1_000);
    expect(SWEEP_RETRY_CAP_MS).toBe(30_000);
    expect(SWEEP_CAUGHT_UP_MARGIN_MS).toBe(2_000);
    expect(SWEEP_PAGES).toBe(20);
    expect(QUIT_WAIT_MS).toBe(2_000);
  });
});

describe('start, sweeping and current', () => {
  it('nothing runs before start', () => {
    const s = setup();
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.sweep.current()).toBeUndefined();
    expect(s.openOrders).not.toHaveBeenCalled();
  });

  it('start runs a round at once: the store, then Kalshi', async () => {
    const s = setup({ open: [unlisted('A')] });
    s.sweep.start();
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.sweep.current()).toBeDefined();
    await flush();
    expect(s.openOrders).toHaveBeenCalledTimes(1);
    expect(s.getOrders).toHaveBeenCalledTimes(1);
    expect(s.batchCancel).toHaveBeenCalledTimes(1);
  });

  it('a second start while a round runs does nothing', async () => {
    const d = deferred<CommittedOrder[]>();
    const s = setup({ open: d });
    s.sweep.start();
    s.sweep.start();
    await flush();
    s.sweep.start();
    d.resolve([]);
    await flush();
    expect(s.openOrders).toHaveBeenCalledTimes(1);
    expect(s.getOrders).toHaveBeenCalledTimes(1);
  });

  it('a second start while the next round is armed does nothing: no round, no second timer', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.timers).toHaveLength(1);
    s.sweep.start();
    await flush();
    expect(s.openOrders).toHaveBeenCalledTimes(1);
    expect(s.timers).toHaveLength(1);
    expect(s.pending()).toHaveLength(1);
  });

  it('after a sweep ended, start begins a new one, with the backoff from 1 s again', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    expect(s.timers[0]?.ms).toBe(1000);
    await s.fire();
    expect(s.timers[1]?.ms).toBe(2000);
    s.st.open = [];
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.sweep.current()).toBeUndefined();
    const rounds = s.openOrders.mock.calls.length;
    s.st.open = [held({ key: 'kC', state: 'committed' })];
    await s.run();
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.openOrders.mock.calls.length).toBe(rounds + 1);
    expect(s.timers.at(-1)?.ms).toBe(1000);
  });

  it('current() is pending while the round runs and resolves when it ends', async () => {
    const d = deferred<CommittedOrder[]>();
    const s = setup({ open: d });
    s.sweep.start();
    const p = s.sweep.current();
    expect(p).toBeDefined();
    let ended = false;
    void p?.then(() => {
      ended = true;
    });
    await flush();
    expect(ended).toBe(false);
    d.resolve([]);
    await flush();
    expect(ended).toBe(true);
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.sweep.current()).toBeUndefined();
  });

  it('current() never rejects, whatever the round does', async () => {
    const cases: SetupOptions[] = [
      { open: 'reject' },
      { open: 'sync-throw' },
      { open: [unlisted('A')], pages: ['reject'] },
      { open: [unlisted('A')], batches: ['reject'] },
      { open: [unlisted('A')], batches: ['sync-throw'] },
      { open: [unlisted('A')], batches: [by({ OA: 'not-found' })], reads: { OA: 'reject' } },
      { ts: 'reject' },
      { ts: 'sync-throw' },
    ];
    for (const c of cases) {
      const s = setup(c);
      s.sweep.start();
      await expect(s.sweep.current()).resolves.toBeUndefined();
      s.sweep.stop();
    }
  });
});

describe('the targets', () => {
  it("are improvedbroccoli's resting orders by client order ID and by order ID, and its accepted and cancel-asked ones the list does not show, each once", async () => {
    const s = setup({
      open: [
        held({ key: 'kA', id: 'OA', ticker: 'TA' }), // listed by client order ID
        held({ key: 'kB', id: 'OB', ticker: 'TB' }), // listed by order ID only
        held({ key: 'kC', id: 'OC', ticker: 'TC' }), // accepted, not listed
        held({ key: 'kD', id: 'OD', ticker: 'TD', state: 'cancel-asked' }), // not listed
        held({ key: 'kE', id: 'OE', ticker: 'TE', state: 'unknown' }), // not a target
        held({ key: 'kF', state: 'committed' }), // not a target
        held({ key: 'kalshi:OG', id: 'OG', ticker: 'TG', source: 'kalshi' }), // not improvedbroccoli's, unlisted
        held({ key: 'kalshi:OH', id: 'OH', ticker: 'TH', source: 'kalshi' }), // not improvedbroccoli's, listed
      ],
      pages: [page([ord('OA', 'kA', 'TA'), ord('OB', 'zzz', 'TB'), ord('OX', 'foreign', 'TX'), ord('OH', 'kalshi:OH', 'TH')])],
    });
    await s.run();
    expect(s.batchCalls).toHaveLength(1);
    expect(s.entryIds()).toEqual(['OA', 'OB', 'OC', 'OD']);
    expect(s.batchCalls[0]?.entries.find((e) => e.orderId === 'OA')).toEqual({ orderId: 'OA', marketTicker: 'TA' });
    expect(s.batchCalls[0]?.entries.find((e) => e.orderId === 'OB')).toEqual({ orderId: 'OB', marketTicker: 'TB' });
    expect(s.batchCalls[0]?.entries.find((e) => e.orderId === 'OC')).toEqual({ orderId: 'OC', marketTicker: 'TC' });
    expect(s.batchCalls[0]?.entries.find((e) => e.orderId === 'OD')).toEqual({ orderId: 'OD', marketTicker: 'TD' });
  });

  it('an order that is not improvedbroccoli is never a target, and does not hold the sweep back', async () => {
    const s = setup({ open: [], pages: [page([ord('OX', 'foreign', 'TX'), ord('OY', 'other', 'TY')])] });
    await s.run();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.steps).toEqual([]);
    expect(s.lines).toEqual([DONE]);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it('a store order of improvedbroccoli matched twice (by key and by order ID) and listed twice is one entry', async () => {
    const s = setup({
      open: [held({ key: 'kA', id: 'OA', ticker: 'TA' })],
      pages: [page([ord('OA', 'kA', 'TA'), ord('OA', 'kA', 'TA')], 'c1'), page([ord('OA', 'kA', 'TA')])],
    });
    await s.run();
    expect(s.entryIds()).toEqual(['OA']);
    expect(s.batchCalls[0]?.entries).toHaveLength(1);
  });

  it('a listed order found by its order ID writes its step under the store key', async () => {
    const s = setup({
      open: [held({ key: 'kB', id: 'OB', ticker: 'TB' })],
      pages: [page([ord('OB', 'zzz', 'TB')])],
    });
    await s.run();
    expect(s.steps).toEqual([{ orderKey: 'kB', kind: 'canceled', atMs: START_MS, count: 100, orderId: 'OB' }]);
  });

  it('reads the trading account\'s resting orders when it is an integer 1 to 63, on every page and every round (KaDesk\'s decision 57 point 1)', async () => {
    const s = setup({ account: 4, pages: [page([], 'a'), page([], '')] });
    await s.run();
    expect(s.listCalls).toEqual([
      { status: 'resting', cursor: undefined, limit: 1000, subaccount: 4 },
      { status: 'resting', cursor: 'a', limit: 1000, subaccount: 4 },
    ]);
    const one = setup({ account: 1 });
    await one.run();
    expect(one.listCalls).toEqual([{ status: 'resting', cursor: undefined, limit: 1000, subaccount: 1 }]);
    const edge = setup({ account: 63 });
    await edge.run();
    expect(edge.listCalls).toEqual([{ status: 'resting', cursor: undefined, limit: 1000, subaccount: 63 }]);
  });

  it('reads every subaccount (names none) when the account is 0, as before 12b (a run whose main named no subaccount)', async () => {
    const s = setup({ account: 0, pages: [page([], 'a'), page([], '')] });
    await s.run();
    expect(s.listCalls).toEqual([
      { status: 'resting', cursor: undefined, limit: 1000 },
      { status: 'resting', cursor: 'a', limit: 1000 },
    ]);
    for (const c of s.listCalls) expect(c).not.toHaveProperty('subaccount');
  });

  it('with account 0 the listed orders of every subaccount are matched, but the store-derived targets are the account-0 rows only', async () => {
    const s = setup({
      account: 0,
      open: [held({ key: 'k0', id: 'O0', subaccount: 0 }), held({ key: 'k4', id: 'O4', subaccount: 4 }), held({ key: 'k5', id: 'O5', subaccount: 5 })],
      pages: [page([ord('O5', 'k5')])],
    });
    await s.run();
    expect(s.entryIds()).toEqual(['O0', 'O5']);
  });

  it('with an account, the store-derived targets are the rows of that account only: rows of account 0 are left alone when the account is 4', async () => {
    const s = setup({
      account: 4,
      open: [
        held({ key: 'k0a', id: 'O0a', ticker: 'T0a', subaccount: 0 }),
        held({ key: 'k4a', id: 'O4a', ticker: 'T4a', subaccount: 4 }),
        held({ key: 'k0b', id: 'O0b', state: 'cancel-asked', subaccount: 0 }),
        held({ key: 'k4b', id: 'O4b', state: 'cancel-asked', subaccount: 4 }),
        held({ key: 'k9', id: 'O9', subaccount: 9 }),
        held({ key: 'kx', id: 'OX' }),
      ],
    });
    await s.run();
    expect(s.entryIds()).toEqual(['O4a', 'O4b']);
    expect(s.batchCalls[0]?.entries.find((e) => e.orderId === 'O4a')?.marketTicker).toBe('T4a');
    // No entry names a subaccount: Kalshi refuses the whole batch when one names another account's.
    for (const e of s.batchCalls[0]?.entries ?? []) expect(e).not.toHaveProperty('subaccount');
  });

  it('with no account (undefined, a throw, 64, a fraction), the store-derived targets are the rows of any account', async () => {
    for (const account of [undefined, 'throw', 64, 1.5]) {
      const s = setup({
        account,
        open: [held({ key: 'k0', id: 'O0', subaccount: 0 }), held({ key: 'k4', id: 'O4', subaccount: 4 }), held({ key: 'kx', id: 'OX' })],
      });
      await s.run();
      expect(s.entryIds()).toEqual(['O0', 'O4', 'OX']);
    }
  });

  it('a stale open row of another account does not keep the sweep from done once the trading account\'s orders are gone', async () => {
    const s = setup({
      account: 4,
      open: [held({ key: 'k0', id: 'O0', subaccount: 0 }), held({ key: 'k4', id: 'O4', subaccount: 4 })],
      batches: [by({ O4: 'canceled' })],
    });
    await s.run();
    expect(s.entryIds()).toEqual(['O4']);
    expect(s.readCalls).toEqual([]);
    expect(s.lines).toEqual([DONE]);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it('a row committed or unknown in another account still holds done back (the order lookup settles it in its own account)', async () => {
    for (const state of ['committed', 'unknown']) {
      const s = setup({ account: 4, open: [held({ key: 'k0', id: 'O0', state, subaccount: 0 })] });
      await s.run();
      expect(s.batchCancel).not.toHaveBeenCalled();
      expect(s.lines).not.toContain(DONE);
      expect(s.sweep.sweeping()).toBe(true);
      s.sweep.stop();
    }
  });

  it('reads every subaccount (names none) when the account is undefined, throws, is 64, or is not an integer 0 to 63', async () => {
    for (const account of [undefined, 'throw', 64, -1, 1.5, NaN, '4', null]) {
      const s = setup({ account });
      await s.run();
      expect(s.listCalls).toEqual([{ status: 'resting', cursor: undefined, limit: 1000 }]);
      for (const c of s.listCalls) expect(c).not.toHaveProperty('subaccount');
    }
  });

  it('asks for the account at each round: a change between rounds is followed', async () => {
    // No offset is measured, so the first round isn't done and the next is armed.
    const s = setup({ account: 4, offset: undefined, pages: [page([], ''), page([], '')] });
    await s.run();
    expect(s.listCalls).toEqual([{ status: 'resting', cursor: undefined, limit: 1000, subaccount: 4 }]);
    s.st.account = undefined;
    await s.fire();
    expect(s.listCalls[1]).toEqual({ status: 'resting', cursor: undefined, limit: 1000 });
    s.st.account = 7;
    await s.fire();
    expect(s.listCalls[2]).toEqual({ status: 'resting', cursor: undefined, limit: 1000, subaccount: 7 });
    s.sweep.stop();
  });

  it('asks Kalshi for resting orders, 1,000 a page, every subaccount (no account), the first cursor undefined and then each page cursor', async () => {
    const s = setup({ pages: [page([], 'a'), page([], 'b'), page([], '')] });
    await s.run();
    expect(s.listCalls).toEqual([
      { status: 'resting', cursor: undefined, limit: 1000 },
      { status: 'resting', cursor: 'a', limit: 1000 },
      { status: 'resting', cursor: 'b', limit: 1000 },
    ]);
    for (const c of s.listCalls) expect(c).not.toHaveProperty('subaccount');
  });

  it('an unreadable store fails the round: nothing is cancelled, the next round is armed', async () => {
    const s = setup({ open: 'reject' });
    await s.run();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.steps).toEqual([]);
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.pending()).toHaveLength(1);
    expect(s.timers[0]?.ms).toBe(1000);
    expect(s.lines).not.toContain(DONE);
  });
});

describe('the batches', () => {
  it('hold batchSize() entries each, at the kill priority, with the market on each entry', async () => {
    const s = setup({ size: 2, open: ['A', 'B', 'C', 'D', 'E'].map(unlisted) });
    await s.run();
    expect(s.batchCalls.map((c) => c.entries.length)).toEqual([2, 2, 1]);
    for (const c of s.batchCalls) expect(c.priority).toBe('kill');
    const all = s.batchCalls.flatMap((c) => c.entries);
    expect(all.map((e) => e.orderId).sort()).toEqual(['OA', 'OB', 'OC', 'OD', 'OE']);
    for (const e of all) expect(e.marketTicker).toBe(`T${e.orderId.slice(1)}`);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it('a batch of exactly batchSize() is one call', async () => {
    const s = setup({ size: 3, open: ['A', 'B', 'C'].map(unlisted) });
    await s.run();
    expect(s.batchCalls.map((c) => c.entries.length)).toEqual([3]);
  });

  it('a first batch that is done keeps its steps when the second batch is refused', async () => {
    const s = setup({
      size: 1,
      open: ['A', 'B'].map(unlisted),
      batches: [allCanceled, { kind: 'refused', status: 409, code: 'exchange_is_paused' }],
    });
    await s.run();
    expect(s.steps).toHaveLength(1);
    expect(s.steps[0]).toMatchObject({ kind: 'canceled' });
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.lines).not.toContain(DONE);
  });
});

describe("each entry's result", () => {
  it('canceled writes the canceled step for the key, and settles the order: the sweep is done', async () => {
    const s = setup({ open: [unlisted('A')] });
    await s.run();
    expect(s.steps).toEqual([{ orderKey: 'kA', kind: 'canceled', atMs: START_MS, count: 100, orderId: 'OA' }]);
    expect(s.getOrder).not.toHaveBeenCalled();
    expect(s.lines).toEqual([DONE]);
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.pending()).toHaveLength(0);
  });

  it.each([
    ['canceled', 'canceled'],
    ['executed', 'executed'],
  ])('not-found is checked with getOrder: %s writes the step and counts the order gone', async (status, kind) => {
    const s = setup({
      open: [unlisted('A')],
      batches: [by({ OA: 'not-found' })],
      reads: { OA: readOf(ord('OA', 'kA', 'TA', status)) },
    });
    await s.run();
    expect(s.readCalls).toEqual(['OA']);
    expect(s.steps).toEqual([{ orderKey: 'kA', kind, atMs: START_MS, orderId: 'OA' }]);
    expect(s.lines).toEqual([DONE]);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it.each([
    ['resting', readOf(ord('OA', 'kA', 'TA', 'resting')), 0],
    ['not found', { kind: 'not-found' } as OrderRead, 1],
    ['failed', { kind: 'failed', code: 'http-500' } as unknown as OrderRead, 0],
    ['a rejection', 'reject' as const, 0],
  ])('not-found with getOrder %s proves nothing: the order is kept for the next round', async (_name, read, absent) => {
    const s = setup({ open: [unlisted('A')], batches: [by({ OA: 'not-found' })], reads: { OA: read } });
    await s.run();
    expect(s.readCalls).toEqual(['OA']);
    expect(s.steps.filter((x) => x.kind === 'canceled' || x.kind === 'executed')).toEqual([]);
    expect(s.lines).not.toContain(DONE);
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.pending()).toHaveLength(1);
    expect(s.lines).toEqual([ROUND(0, 1, 1, absent)]);
  });

  it.each([['refused' as const], ['unknown' as const]])('%s is kept for the next round, nothing written, no lookup', async (kind) => {
    const s = setup({ open: [unlisted('A')], batches: [by({ OA: kind })] });
    await s.run();
    expect(s.steps).toEqual([]);
    expect(s.getOrder).not.toHaveBeenCalled();
    expect(s.lines).toEqual([ROUND(0, 1, 1)]);
    expect(s.pending()).toHaveLength(1);
  });

  it('a mixed batch: each entry by its own result, and the line counts them', async () => {
    const s = setup({
      open: ['A', 'B', 'C', 'D'].map(unlisted),
      batches: [by({ OA: 'canceled', OB: 'not-found', OC: 'refused', OD: 'unknown' })],
      reads: { OB: readOf(ord('OB', 'kB', 'TB', 'canceled')) },
    });
    await s.run();
    expect(s.steps).toEqual([
      { orderKey: 'kA', kind: 'canceled', atMs: START_MS, count: 100, orderId: 'OA' },
      { orderKey: 'kB', kind: 'canceled', atMs: START_MS, orderId: 'OB' },
    ]);
    expect(s.readCalls).toEqual(['OB']);
    expect(s.lines).toEqual([ROUND(2, 2, 1)]);
  });

  it('a kept order is cancelled again by the next round, which then ends the sweep', async () => {
    const s = setup({ open: [unlisted('A')], batches: [by({ OA: 'refused' }), allCanceled] });
    await s.run();
    expect(s.lines).toEqual([ROUND(0, 1, 1)]);
    await s.fire();
    expect(s.batchCalls).toHaveLength(2);
    expect(s.entryIds(1)).toEqual(['OA']);
    expect(s.steps).toEqual([{ orderKey: 'kA', kind: 'canceled', atMs: START_MS, count: 100, orderId: 'OA' }]);
    expect(s.lines.at(-1)).toBe(DONE);
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.pending()).toHaveLength(0);
  });
});

describe('a whole batch refused or unknown', () => {
  it.each([
    ['exchange_is_paused', { kind: 'refused', status: 409, code: 'exchange_is_paused' } as BatchCancelOutcome],
    ['trading_is_paused', { kind: 'refused', status: 409, code: 'trading_is_paused' } as BatchCancelOutcome],
    ['unknown', { kind: 'unknown' } as BatchCancelOutcome],
    ['a rejection', 'reject' as const],
    ['a throw', 'sync-throw' as const],
  ])('%s: every entry stays for the next round (not split), nothing written, no lookup', async (_name, outcome) => {
    const s = setup({ size: 2, open: ['A', 'B'].map(unlisted), batches: [outcome, allCanceled] });
    await s.run();
    expect(s.batchCalls).toHaveLength(1);
    expect(s.steps).toEqual([]);
    expect(s.getOrder).not.toHaveBeenCalled();
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.pending()).toHaveLength(1);
    expect(s.timers[0]?.ms).toBe(1000);
    expect(s.lines).not.toContain(DONE);
    await s.fire();
    expect(s.entryIds(1)).toEqual(['OA', 'OB']);
    expect(s.steps.map((x) => x.orderKey).sort()).toEqual(['kA', 'kB']);
    expect(s.lines.at(-1)).toBe(DONE);
  });
});

describe('the list incomplete', () => {
  it.each([
    ['a failed page', (): PageStep[] => [page([ord('OL', 'kL', 'TL')], 'c1'), failedPage()]],
    ['a rejected page', (): PageStep[] => [page([ord('OL', 'kL', 'TL')], 'c1'), 'reject']],
    ['a skipped page', (): PageStep[] => [page([ord('OL', 'kL', 'TL')], '', 1)]],
    [
      'more pages than the limit',
      (): PageStep[] => Array.from({ length: SWEEP_PAGES + 1 }, (_, i) => page(i === 0 ? [ord('OL', 'kL', 'TL')] : [], `c${i}`)),
    ],
  ])('%s: the orders it did list are still cancelled, but the sweep is not done', async (_name, pages) => {
    const s = setup({ open: [held({ key: 'kL', id: 'OL', ticker: 'TL' }), unlisted('A')], pages: pages() });
    await s.run();
    expect(s.entryIds()).toEqual(['OA', 'OL']);
    expect(s.steps.map((x) => x.orderKey).sort()).toEqual(['kA', 'kL']);
    expect(s.lines).not.toContain(DONE);
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.pending()).toHaveLength(1);
  });

  it('a failed first page: the store-only targets are still cancelled, and the sweep is not done', async () => {
    const s = setup({ open: [unlisted('A')], pages: [failedPage()] });
    await s.run();
    expect(s.entryIds()).toEqual(['OA']);
    expect(s.lines).not.toContain(DONE);
    expect(s.sweep.sweeping()).toBe(true);
  });

  it('reads at most SWEEP_PAGES pages', async () => {
    const s = setup({ pages: Array.from({ length: SWEEP_PAGES + 5 }, (_, i) => page([], `c${i}`)) });
    await s.run();
    expect(s.getOrders).toHaveBeenCalledTimes(SWEEP_PAGES);
    expect(s.lines).not.toContain(DONE);
  });

  it('exactly SWEEP_PAGES pages, the last with an empty cursor, is complete', async () => {
    const s = setup({ open: [unlisted('A')], pages: Array.from({ length: SWEEP_PAGES }, (_, i) => page([], i === SWEEP_PAGES - 1 ? '' : `c${i}`)) });
    await s.run();
    expect(s.getOrders).toHaveBeenCalledTimes(SWEEP_PAGES);
    expect(s.lines).toEqual([DONE]);
  });

  it('a later round with a complete list ends the sweep', async () => {
    const s = setup({ open: [unlisted('A')], pages: [failedPage(), page([])] });
    await s.run();
    expect(s.lines).not.toContain(DONE);
    s.st.open = [];
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
  });
});

describe('done only when every condition holds', () => {
  it('all hold: done, with the line, no timer, no round after', async () => {
    const s = setup({ open: [unlisted('A')] });
    await s.run();
    expect(s.lines).toEqual([DONE]);
    expect(s.pending()).toHaveLength(0);
    expect(s.timers).toHaveLength(0);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it('nothing to cancel at all, everything else holding: done', async () => {
    const s = setup();
    await s.run();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.lines).toEqual([DONE]);
  });

  it.each([
    ['one ms short', CAUGHT_UP_TS - 1, 0, false],
    ['exactly the start plus the margin', CAUGHT_UP_TS, 0, true],
    ['past it', CAUGHT_UP_TS + 5000, 0, true],
    ['an offset of 500 moves the bar: exactly short', CAUGHT_UP_TS + 499, 500, false],
    ['an offset of 500: exactly at it', CAUGHT_UP_TS + 500, 500, true],
    ['an offset of -500: exactly at it', CAUGHT_UP_TS - 500, -500, true],
    ['an offset of -500: short', CAUGHT_UP_TS - 501, -500, false],
    ['an offset not measured, however late Kalshi is', CAUGHT_UP_TS + 1_000_000, undefined, false],
  ])('Kalshi caught up: %s', async (_name, ts, offset, caughtUp) => {
    const s = setup({ open: [unlisted('A')], ts, offset });
    await s.run();
    expect(s.lines.includes(DONE)).toBe(caughtUp);
    expect(s.sweep.sweeping()).toBe(!caughtUp);
    // the order is cancelled either way
    expect(s.steps).toHaveLength(1);
  });

  it.each([['a rejection', 'reject' as const], ['a throw', 'sync-throw' as const]])('Kalshi caught up: the read failing (%s) is not caught up', async (_name, ts) => {
    const s = setup({ ts });
    await s.run();
    expect(s.lines).not.toContain(DONE);
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.pending()).toHaveLength(1);
  });

  it('the start time is fixed at start(): a later round does not move the bar', async () => {
    const s = setup({ ts: CAUGHT_UP_TS - 1 });
    await s.run();
    expect(s.lines).not.toContain(DONE);
    s.st.nowMs = 50_000;
    s.st.ts = CAUGHT_UP_TS;
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
  });

  it('the offset is read each round: measured later, it ends the sweep', async () => {
    const s = setup({ offset: undefined });
    await s.run();
    expect(s.lines).not.toContain(DONE);
    s.st.offset = 0;
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
  });

  it("the list showing one of improvedbroccoli's orders is not done, though it was cancelled; the next round's empty list is", async () => {
    const s = setup({ open: [held({ key: 'kA', id: 'OA', ticker: 'TA' })], pages: [page([ord('OA', 'kA', 'TA')]), page([])] });
    await s.run();
    expect(s.steps).toHaveLength(1);
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toMatch(ROUND_LINE);
    expect(s.lines).not.toContain(DONE);
    s.st.open = [];
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
  });

  it('a target not cancelled or proved gone is not done', async () => {
    const s = setup({ open: [unlisted('A'), unlisted('B')], batches: [by({ OB: 'unknown' })] });
    await s.run();
    expect(s.steps).toHaveLength(1);
    expect(s.lines).toEqual([ROUND(1, 1, 1)]);
  });

  it.each([['committed'], ['unknown']])("a %s order of improvedbroccoli's in the store is not done, though nothing else is left", async (state) => {
    const s = setup({ open: [held({ key: 'kC', state })] });
    await s.run();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.lines).not.toContain(DONE);
    expect(s.sweep.sweeping()).toBe(true);
    s.st.open = [];
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
  });

  it("a committed or unknown order that is not improvedbroccoli's does not hold the sweep back", async () => {
    const s = setup({
      open: [held({ key: 'kalshi:O1', id: 'O1', state: 'unknown', source: 'kalshi' }), held({ key: 'kalshi:O2', state: 'committed', source: 'kalshi' })],
    });
    await s.run();
    expect(s.lines).toEqual([DONE]);
  });

  it('a store that shows nothing of improvedbroccoli left, after a cancel, is done in the later round', async () => {
    const s = setup({ open: [unlisted('A')], ts: CAUGHT_UP_TS - 1 });
    await s.run();
    expect(s.steps).toHaveLength(1);
    expect(s.lines).not.toContain(DONE);
    s.st.open = [];
    s.st.ts = CAUGHT_UP_TS;
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
  });
});

describe('the backoff', () => {
  it('is 1 s, doubling to 30 s; the line is said once while its counts stay the same, with the first wait in seconds', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    const want = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];
    for (let i = 0; i < want.length; i++) {
      expect(s.timers[i]?.ms).toBe(want[i]);
      expect(s.pending()).toHaveLength(1);
      expect(s.lines).toEqual([ROUND(0, 0, 1)]);
      if (i < want.length - 1) await s.fire();
    }
    expect(s.sweep.sweeping()).toBe(true);
  });

  it('a failed round backs off as any other', async () => {
    const s = setup({ open: 'reject' });
    await s.run();
    await s.fire();
    await s.fire();
    expect(s.timers.map((t) => t.ms)).toEqual([1000, 2000, 4000]);
  });
});

describe('the press ending (stopping() turning false)', () => {
  it('ends the sweep: no round, no timer, said once', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    expect(s.lines).toHaveLength(1);
    s.st.stopping = false;
    await s.fire(0);
    expect(s.getOrders).toHaveBeenCalledTimes(1);
    expect(s.openOrders).toHaveBeenCalledTimes(1);
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.sweep.current()).toBeUndefined();
    expect(s.pending()).toHaveLength(0);
    expect(s.timers).toHaveLength(1);
    expect(s.lines).toHaveLength(2);
    expect(s.lines[1]).toMatch(/^kill switch: sweep: /);
    expect(s.lines[1]).not.toBe(DONE);
    expect(s.lines[1]).not.toMatch(ROUND_LINE);
    // a stale timer firing again says nothing more and runs nothing
    s.timers[0]?.fn();
    await flush();
    expect(s.lines).toHaveLength(2);
    expect(s.openOrders).toHaveBeenCalledTimes(1);
  });

  it('turning false during a round arms nothing after it', async () => {
    const d = deferred<BatchCancelOutcome>();
    const s = setup({ open: [unlisted('A')], batches: [d] });
    s.sweep.start();
    await flush();
    s.st.stopping = false;
    d.resolve({ kind: 'unknown' });
    await flush();
    expect(s.pending()).toHaveLength(0);
    expect(s.timers).toHaveLength(0);
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.sweep.current()).toBeUndefined();
  });

  it('a start at a later press begins a fresh sweep', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    s.st.stopping = false;
    await s.fire(0);
    expect(s.sweep.sweeping()).toBe(false);
    s.st.stopping = true;
    await s.run();
    expect(s.openOrders).toHaveBeenCalledTimes(2);
    expect(s.sweep.sweeping()).toBe(true);
  });
});

describe('a batch refused whole that is not a pause is split (W1)', () => {
  const refused = (code: string, status: number): BatchCancelOutcome => ({ kind: 'refused', status, code }) as unknown as BatchCancelOutcome;

  it.each([
    ['invalid_parameters', 400],
    ['bad-request', 0],
    ['too-large', 0],
  ] as [string, number][])('%s halves the size, and the entries go again in smaller batches in the same round', async (code, status) => {
    const s = setup({ size: 4, open: ['A', 'B', 'C', 'D'].map(unlisted), batches: [refused(code, status)] });
    await s.run();
    expect(s.batchCalls.map((c) => c.entries.length)).toEqual([4, 2, 2]);
    expect(s.steps).toHaveLength(4);
    expect(s.lines).toEqual([DONE]);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it('a batch smaller than the size halves its own length', async () => {
    const s = setup({ size: 100, open: ['A', 'B', 'C'].map(unlisted), batches: [refused('invalid_parameters', 400)] });
    await s.run();
    expect(s.batchCalls.map((c) => c.entries.length)).toEqual([3, 1, 1, 1]);
    expect(s.lines).toEqual([DONE]);
  });

  it('keeps halving down to 1; at size 1 an entry still refused stays for the next round, which starts at 1', async () => {
    const r = refused('invalid_parameters', 400);
    const s = setup({ size: 4, open: ['A', 'B', 'C', 'D'].map(unlisted), batches: [r, r, r] });
    await s.run();
    expect(s.batchCalls.map((c) => c.entries.length)).toEqual([4, 2, 1, 1, 1, 1]);
    expect(s.steps.map((x) => x.orderKey).sort()).toEqual(['kB', 'kC', 'kD']);
    expect(s.lines).toEqual([ROUND(3, 1, 1)]);
    expect(s.sweep.sweeping()).toBe(true);
    await s.fire();
    expect(s.batchCalls.slice(6).map((c) => c.entries.length)).toEqual([1, 1, 1, 1]);
    expect(s.lines.at(-1)).toBe(DONE);
  });

  it('a single entry refused whole is not sent again in the round: it stays for the next', async () => {
    const s = setup({ size: 4, open: [unlisted('A')], batches: [refused('invalid_parameters', 400), allCanceled] });
    await s.run();
    expect(s.batchCalls).toHaveLength(1);
    expect(s.steps).toEqual([]);
    expect(s.lines).toEqual([ROUND(0, 1, 1)]);
    await s.fire();
    expect(s.batchCalls).toHaveLength(2);
    expect(s.lines.at(-1)).toBe(DONE);
  });

  it.each([
    ['trading_is_paused', 409],
    ['exchange_is_paused', 409],
    ['too_many_requests', 429],
    ['unauthorized', 401],
    ['no-trading-key', 0],
    ['not-sent', 0],
  ] as [string, number][])('%s says nothing about the batch: it is not split, and the entries stay whole for the next round', async (code, status) => {
    const s = setup({ size: 4, open: ['A', 'B', 'C', 'D'].map(unlisted), batches: [refused(code, status), allCanceled] });
    await s.run();
    expect(s.batchCalls.map((c) => c.entries.length)).toEqual([4]);
    expect(s.lines).toEqual([ROUND(0, 4, 1)]);
    // the next round goes at the full size again: the cap fell only for a refusal about the batch
    await s.fire();
    expect(s.batchCalls.slice(1).map((c) => c.entries.length)).toEqual([4]);
  });

  it.each([
    ['too_many_orders_in_batch', 400],
    ['invalid_order', 400],
    ['other', 400],
  ] as [string, number][])('%s is about the batch: it is split', async (code, status) => {
    const s = setup({ size: 4, open: ['A', 'B', 'C', 'D'].map(unlisted), batches: [refused(code, status)] });
    await s.run();
    expect(s.batchCalls.map((c) => c.entries.length)).toEqual([4, 2, 2]);
  });

  it('a fresh sweep starts again from batchSize()', async () => {
    const s = setup({ size: 4, open: ['A', 'B', 'C', 'D'].map(unlisted), batches: [refused('invalid_parameters', 400)] });
    await s.run();
    expect(s.batchCalls.map((c) => c.entries.length)).toEqual([4, 2, 2]);
    expect(s.sweep.sweeping()).toBe(false);
    await s.run();
    expect(s.batchCalls.slice(3).map((c) => c.entries.length)).toEqual([4]);
  });
});

describe('nudge (W2)', () => {
  it('runs the armed round now: the timer is cleared, and the next round is armed after it', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    expect(s.openOrders).toHaveBeenCalledTimes(1);
    s.sweep.nudge();
    expect(s.timers[0]?.cleared).toBe(true);
    expect(s.sweep.current()).toBeDefined();
    await flush();
    expect(s.openOrders).toHaveBeenCalledTimes(2);
    expect(s.timers).toHaveLength(2);
    expect(s.timers[1]?.ms).toBe(2000);
    expect(s.pending()).toHaveLength(1);
  });

  it('a nudged round that finds nothing left ends the sweep', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    s.st.open = [];
    s.sweep.nudge();
    await flush();
    expect(s.lines.at(-1)).toBe(DONE);
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.pending()).toHaveLength(0);
  });

  it('does nothing while a round runs, before a start, after the sweep ended, and after stop', async () => {
    const d = deferred<CommittedOrder[]>();
    const s = setup({ open: d });
    s.sweep.nudge();
    expect(s.openOrders).not.toHaveBeenCalled();
    s.sweep.start();
    await flush();
    s.sweep.nudge();
    s.sweep.nudge();
    expect(s.openOrders).toHaveBeenCalledTimes(1);
    d.resolve([]);
    await flush();
    expect(s.lines).toEqual([DONE]);
    s.sweep.nudge();
    await flush();
    expect(s.openOrders).toHaveBeenCalledTimes(1);

    const t = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await t.run();
    t.sweep.stop();
    t.sweep.nudge();
    await flush();
    expect(t.openOrders).toHaveBeenCalledTimes(1);
  });

  it('never throws, though the timer cannot be cleared', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    s.clearTimer.mockImplementation(() => {
      throw new Error('clear boom');
    });
    expect(() => s.sweep.nudge()).not.toThrow();
    await flush();
    expect(s.openOrders).toHaveBeenCalledTimes(2);
  });
});

describe("the targets also include an order the store ties to improvedbroccoli another way (W4)", () => {
  it("a resting order of an order group main holds is a target, though the store holds nothing: no step, and the sweep isn't done until the list shows none", async () => {
    const s = setup({
      groups: ['grp1'],
      pages: [page([ord('OG', 'zzz', 'TG', 'resting', 'grp1'), ord('OX', 'foreign', 'TX', 'resting', 'other'), ord('OY', 'foreign2', 'TY')])],
    });
    await s.run();
    expect(s.batchCalls).toHaveLength(1);
    expect(s.batchCalls[0]?.entries).toEqual([{ orderId: 'OG', marketTicker: 'TG' }]);
    expect(s.steps).toEqual([]);
    expect(s.lines).toEqual([ROUND(1, 0, 1)]);
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
  });

  it('groupIds throwing counts as none, and a group order is then not a target', async () => {
    const s = setup({ groups: 'throw', pages: [page([ord('OG', 'zzz', 'TG', 'resting', 'grp1')])] });
    await s.run();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.lines).toEqual([DONE]);
  });

  it("an order whose client order ID the store holds as improvedbroccoli's, an ended row included, is a target (read once, however often it is listed)", async () => {
    const s = setup({
      rows: { [UUID_A]: held({ key: UUID_A, state: 'canceled' }) },
      pages: [page([ord('OU', UUID_A, 'TU'), ord('OU', UUID_A, 'TU')], 'c1'), page([ord('OU', UUID_A, 'TU')])],
    });
    await s.run();
    expect(s.ledgerReads).toEqual([UUID_A]);
    expect(s.batchCalls).toHaveLength(1);
    expect(s.batchCalls[0]?.entries).toEqual([{ orderId: 'OU', marketTicker: 'TU' }]);
    expect(s.steps).toEqual([]);
    expect(s.lines).toEqual([ROUND(1, 0, 1)]);
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
  });

  it("a key the store doesn't hold, or holds as not improvedbroccoli's, is not improvedbroccoli's", async () => {
    const s = setup({
      rows: { [UUID_B]: held({ key: UUID_B, source: 'kalshi' }) },
      pages: [page([ord('OU', UUID_A, 'TU'), ord('OV', UUID_B, 'TV')])],
    });
    await s.run();
    expect(s.ledgerReads).toEqual([UUID_A, UUID_B]);
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.lines).toEqual([DONE]);
  });

  it('is read only for a lower-case UUID that is not matched already', async () => {
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const s = setup({
      groups: ['g'],
      open: [held({ key: UUID_B, id: 'OV', ticker: 'TV' })],
      rows: { [upper]: held({ key: upper }) },
      pages: [
        page([
          ord('OU', upper, 'TU'), // upper case: not improvedbroccoli's form
          ord('OW', 'not-a-uuid', 'TW'),
          ord('OV', UUID_B, 'TV'), // matched by key
          ord('OG', '33333333-3333-4333-8333-333333333333', 'TG', 'resting', 'g'), // matched by group
        ]),
      ],
    });
    await s.run();
    expect(s.ledgerReads).toEqual([]);
    expect(s.entryIds()).toEqual(['OG', 'OV']);
  });

  it('a store read that fails makes the round not done, and the other targets are still cancelled', async () => {
    const s = setup({
      open: [unlisted('A')],
      rows: { [UUID_A]: 'reject' },
      pages: [page([ord('OU', UUID_A, 'TU')]), page([])],
    });
    await s.run();
    expect(s.ledgerReads).toEqual([UUID_A]);
    expect(s.entryIds()).toEqual(['OA']);
    expect(s.lines).not.toContain(DONE);
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.pending()).toHaveLength(1);
  });
});

describe('stopping() before the first batch (W5)', () => {
  it('a press that ends while the list is read stops the round before any cancel', async () => {
    const d = deferred<OrdersRead>();
    const s = setup({ open: [unlisted('A')], pages: [d] });
    s.sweep.start();
    await flush();
    s.st.stopping = false;
    d.resolve(page([]));
    await flush();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.steps).toEqual([]);
    expect(s.lines).toEqual([PRESS_ENDED]);
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.timers).toHaveLength(0);
  });
});

describe('halt (W6)', () => {
  it('while the next round is armed: clears the timer, says the press-ended line once, ends the sweep', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    s.sweep.halt();
    expect(s.timers[0]?.cleared).toBe(true);
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.lines).toEqual([ROUND(0, 0, 1), PRESS_ENDED]);
    s.sweep.halt();
    s.timers[0]?.fn(); // a timer that fires late runs nothing
    await flush();
    expect(s.lines).toHaveLength(2);
    expect(s.openOrders).toHaveBeenCalledTimes(1);
  });

  it('while a round runs: the round finishes without a cancel, a step, a line or a timer', async () => {
    const d = deferred<CommittedOrder[]>();
    const s = setup({ open: d });
    s.sweep.start();
    await flush();
    s.sweep.halt();
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.lines).toEqual([PRESS_ENDED]);
    d.resolve([unlisted('A')]);
    await flush();
    expect(s.getOrders).not.toHaveBeenCalled();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.steps).toEqual([]);
    expect(s.timers).toHaveLength(0);
    expect(s.lines).toEqual([PRESS_ENDED]);
    expect(s.sweep.current()).toBeUndefined();
  });

  it('a round under way at a batch when halted: its answer writes no step and arms nothing', async () => {
    const d = deferred<BatchCancelOutcome>();
    const s = setup({ open: [unlisted('A')], batches: [d] });
    s.sweep.start();
    await flush();
    s.sweep.halt();
    d.resolve(allCanceled([{ orderId: 'OA', marketTicker: 'TA' }]));
    await flush();
    expect(s.steps).toEqual([]);
    expect(s.timers).toHaveLength(0);
    expect(s.lines).toEqual([PRESS_ENDED]);
  });

  it('does not end the sweep for good: the next start begins a fresh one (a new start time, batchSize(), the line said again)', async () => {
    const r: BatchCancelOutcome = { kind: 'refused', status: 400, code: 'invalid_parameters' } as unknown as BatchCancelOutcome;
    const s = setup({ size: 4, open: ['A', 'B', 'C', 'D'].map(unlisted), batches: [r, r, r], ts: CAUGHT_UP_TS - 1 });
    await s.run();
    expect(s.batchCalls.map((c) => c.entries.length)).toEqual([4, 2, 1, 1, 1, 1]);
    expect(s.lines).toEqual([ROUND(3, 1, 1)]);
    s.sweep.halt();
    expect(s.lines).toEqual([ROUND(3, 1, 1), PRESS_ENDED]);
    // started again: the clock moved on, so the bar is later
    s.st.nowMs = 50_000;
    await s.run();
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.batchCalls[6]?.entries).toHaveLength(4); // the size is batchSize() again
    expect(s.timers.at(-1)?.ms).toBe(1000); // the backoff starts again
    expect(s.lines.at(-1)).toBe(ROUND(4, 0, 1));
    s.st.ts = 50_000 + SWEEP_CAUGHT_UP_MARGIN_MS - 1;
    await s.fire();
    expect(s.lines.at(-1)).not.toBe(DONE);
    s.st.ts = 50_000 + SWEEP_CAUGHT_UP_MARGIN_MS;
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
  });

  it('a start while the halted sweep\'s round is still running gets its own round when that one ends', async () => {
    const d = deferred<CommittedOrder[]>();
    const s = setup({ open: d });
    s.sweep.start();
    await flush();
    s.sweep.halt();
    s.sweep.start();
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.openOrders).toHaveBeenCalledTimes(1);
    d.resolve([]);
    await flush();
    expect(s.openOrders).toHaveBeenCalledTimes(2);
    expect(s.lines).toEqual([PRESS_ENDED, DONE]);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it("a start while the halted round is at a batch is not lost: once that round ends, a fresh sweep runs from the new start time, and only it is done", async () => {
    const d = deferred<BatchCancelOutcome>();
    const s = setup({ open: [unlisted('A')], batches: [d] });
    s.sweep.start();
    await flush();
    expect(s.batchCancel).toHaveBeenCalledTimes(1);
    s.sweep.halt();
    s.st.nowMs = 30_000;
    s.st.ts = 30_000 + SWEEP_CAUGHT_UP_MARGIN_MS;
    s.sweep.start();
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.openOrders).toHaveBeenCalledTimes(1); // the fresh round waits for the halted one
    d.resolve(allCanceled([{ orderId: 'OA', marketTicker: 'TA' }]));
    await flush();
    // The halted round's answer wrote nothing; the fresh round cancelled the order again and is done.
    expect(s.openOrders).toHaveBeenCalledTimes(2);
    expect(s.batchCancel).toHaveBeenCalledTimes(2);
    expect(s.steps).toEqual([{ orderKey: 'kA', kind: 'canceled', atMs: 30_000, count: 100, orderId: 'OA' }]);
    expect(s.lines).toEqual([PRESS_ENDED, DONE]);
    expect(s.dones.map((x) => x.startedAtMs)).toEqual([30_000]);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it('halt and start twice while one round runs: one fresh round after it, from the last start time', async () => {
    const d = deferred<CommittedOrder[]>();
    const s = setup({ open: d });
    s.sweep.start();
    await flush();
    s.sweep.halt();
    s.st.nowMs = 20_000;
    s.sweep.start();
    s.sweep.halt();
    s.st.nowMs = 30_000;
    s.st.ts = 30_000 + SWEEP_CAUGHT_UP_MARGIN_MS;
    s.sweep.start();
    d.resolve([]);
    await flush();
    expect(s.openOrders).toHaveBeenCalledTimes(2);
    expect(s.lines).toEqual([PRESS_ENDED, PRESS_ENDED, DONE]);
    expect(s.dones.map((x) => x.startedAtMs)).toEqual([30_000]);
  });

  it('does nothing before a start, after the sweep ended, and after stop; never throws', async () => {
    const s = setup();
    s.sweep.halt();
    expect(s.lines).toEqual([]);
    await s.run();
    expect(s.lines).toEqual([DONE]);
    s.sweep.halt();
    expect(s.lines).toEqual([DONE]);

    const t = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await t.run();
    t.sweep.stop();
    t.sweep.halt();
    expect(t.lines).toHaveLength(1);

    const u = setup({ open: [held({ key: 'kC', state: 'committed' })], throwLog: true });
    await u.run();
    u.clearTimer.mockImplementation(() => {
      throw new Error('clear boom');
    });
    expect(() => u.sweep.halt()).not.toThrow();
    expect(u.sweep.sweeping()).toBe(false);
  });
});

describe('onDone (decision 43: the done ends the press\'s cancels)', () => {
  it('is called once when a sweep is done, with its start time, after the sweep has ended', async () => {
    const s = setup({ open: [unlisted('A')] });
    await s.run();
    expect(s.lines).toEqual([DONE]);
    expect(s.dones).toEqual([{ startedAtMs: START_MS, sweeping: false, current: false }]);
    await flush();
    expect(s.dones).toHaveLength(1);
  });

  it('carries the start time, not the time of the round that was done', async () => {
    const s = setup({ open: [unlisted('A')], ts: CAUGHT_UP_TS - 1 });
    await s.run();
    expect(s.dones).toEqual([]);
    s.st.nowMs = 50_000;
    s.st.open = [];
    s.st.ts = CAUGHT_UP_TS;
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
    expect(s.dones).toEqual([{ startedAtMs: START_MS, sweeping: false, current: false }]);
  });

  it('is not called for a round that is not done: the next round is armed', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    await s.fire();
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.dones).toEqual([]);
    s.sweep.stop();
  });

  it('is not called for a sweep halted while the next round is armed, nor by a late timer', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    s.st.open = [];
    s.sweep.halt();
    s.timers[0]?.fn();
    await flush();
    expect(s.dones).toEqual([]);
    expect(s.lines).toEqual([ROUND(0, 0, 1), PRESS_ENDED]);
  });

  it.each([['halt'], ['stop']] as const)('is not called for a round that would have been done but was cut by %s', async (how) => {
    const d = deferred<OrdersRead>();
    const s = setup({ pages: [d] });
    s.sweep.start();
    await flush();
    s.sweep[how]();
    d.resolve(page([]));
    await flush();
    expect(s.dones).toEqual([]);
    expect(s.lines).not.toContain(DONE);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it('is not called when the press ends (stopping() turns false), before a round or before a batch', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    s.st.stopping = false;
    s.st.open = [];
    await s.fire();
    expect(s.lines).toEqual([ROUND(0, 0, 1), PRESS_ENDED]);
    expect(s.dones).toEqual([]);

    const d = deferred<OrdersRead>();
    const t = setup({ open: [unlisted('A')], pages: [d] });
    t.sweep.start();
    await flush();
    t.st.stopping = false;
    d.resolve(page([]));
    await flush();
    expect(t.batchCancel).not.toHaveBeenCalled();
    expect(t.lines).toEqual([PRESS_ENDED]);
    expect(t.dones).toEqual([]);
  });

  it('a start from inside it begins a fresh sweep, with a new start time and the backoff from 1 s', async () => {
    const s = setup();
    let restarted = false;
    let after: { sweeping: boolean; current: boolean } | undefined;
    s.st.onDone = () => {
      if (restarted) return;
      restarted = true;
      s.st.nowMs = 20_000;
      s.sweep.start();
      after = { sweeping: s.sweep.sweeping(), current: s.sweep.current() !== undefined };
    };
    await s.run();
    expect(after).toEqual({ sweeping: true, current: true });
    // The first sweep was done; the fresh one isn't caught up with its own later start, so it waits.
    expect(s.openOrders).toHaveBeenCalledTimes(2);
    expect(s.lines).toEqual([DONE, WAITING(1)]);
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.timers.map((t) => t.ms)).toEqual([1000]);
    s.st.ts = 20_000 + SWEEP_CAUGHT_UP_MARGIN_MS;
    await s.fire();
    expect(s.lines).toEqual([DONE, WAITING(1), DONE]);
    expect(s.dones.map((x) => x.startedAtMs)).toEqual([START_MS, 20_000]);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it('a throwing onDone harms nothing: the sweep has ended cleanly, and a later start sweeps again', async () => {
    const s = setup({ open: [unlisted('A')] });
    s.st.onDone = () => {
      throw new Error('onDone boom');
    };
    s.sweep.start();
    await expect(s.sweep.current()).resolves.toBeUndefined();
    await flush();
    expect(s.lines).toEqual([DONE]);
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.sweep.current()).toBeUndefined();
    expect(s.timers).toHaveLength(0);
    s.st.nowMs = 20_000;
    s.st.ts = 20_000 + SWEEP_CAUGHT_UP_MARGIN_MS;
    await s.run();
    expect(s.lines).toEqual([DONE, DONE]);
    expect(s.dones.map((x) => x.startedAtMs)).toEqual([START_MS, 20_000]);
  });

  it('a start from inside it that then throws still begins the fresh sweep', async () => {
    const s = setup();
    let restarted = false;
    s.st.onDone = () => {
      if (restarted) return;
      restarted = true;
      s.st.nowMs = 20_000;
      s.sweep.start();
      throw new Error('onDone boom');
    };
    await s.run();
    expect(s.openOrders).toHaveBeenCalledTimes(2);
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.lines).toEqual([DONE, WAITING(1)]);
    s.sweep.stop();
  });

  it('is optional: a sweep without it is done as before', async () => {
    const lines: string[] = [];
    const sweep = createSweep({
      orders: {
        batchCancel: () => Promise.resolve(done([])),
        getOrder: () => Promise.resolve({ kind: 'not-found' } as OrderRead),
        getOrders: () => Promise.resolve(page([])),
      } as unknown as Pick<OrderClient, 'batchCancel' | 'getOrder' | 'getOrders'>,
      ledger: { openOrders: () => Promise.resolve([]), getOrder: () => Promise.resolve(undefined) },
      groupIds: () => [],
      account: () => undefined,
      record: () => undefined,
      userDataTimestamp: () => Promise.resolve(CAUGHT_UP_TS),
      offsetMs: () => 0,
      batchSize: () => 10,
      stopping: () => true,
      log: (l) => lines.push(l),
      now: () => START_MS,
    });
    sweep.start();
    await sweep.current();
    expect(lines).toEqual([DONE]);
    expect(sweep.sweeping()).toBe(false);
  });
});

describe('the round line (W7)', () => {
  it('is said only when its counts differ from the last round line of this sweep', async () => {
    const refusedEntry = by({ OA: 'refused' });
    const s = setup({ open: [unlisted('A'), held({ key: 'kC', state: 'committed' })], batches: [refusedEntry, refusedEntry] });
    await s.run();
    expect(s.lines).toEqual([ROUND(0, 1, 1)]);
    await s.fire();
    expect(s.lines).toEqual([ROUND(0, 1, 1)]); // the same counts: no new line, the wait still doubled
    expect(s.timers[1]?.ms).toBe(2000);
    await s.fire(); // A is cancelled now
    expect(s.lines).toEqual([ROUND(0, 1, 1), ROUND(1, 0, 4)]);
  });

  it('failed rounds count as 0 and 0: said once', async () => {
    const s = setup({ open: 'reject' });
    await s.run();
    await s.fire();
    await s.fire();
    expect(s.lines).toEqual([ROUND(0, 0, 1)]);
  });

  it('a fresh sweep says its first line again, though the counts equal the last line of the halted one', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    await s.fire();
    expect(s.lines).toEqual([ROUND(0, 0, 1)]);
    s.sweep.halt();
    await s.run();
    expect(s.lines).toEqual([ROUND(0, 0, 1), PRESS_ENDED, ROUND(0, 0, 1)]);
  });

  it('carries the count of targets both the cancel and Get Order found absent, the parenthesis only when it is above 0', async () => {
    const s = setup({
      open: ['A', 'B', 'C'].map(unlisted),
      batches: [by({ OA: 'not-found', OB: 'not-found', OC: 'not-found' })],
      reads: { OA: { kind: 'not-found' } as OrderRead, OB: { kind: 'not-found' } as OrderRead, OC: readOf(ord('OC', 'kC', 'TC', 'resting')) },
    });
    await s.run();
    expect(s.lines).toEqual(["kill switch: sweep: 0 of improvedbroccoli's orders cancelled, 3 still to cancel or check (2 not found on Kalshi); again in 1 s"]);
    expect(s.lines[0]).toMatch(ROUND_LINE);
  });

  it.each([
    ['Kalshi not caught up', { ts: CAUGHT_UP_TS - 1 }],
    ['an offset not measured', { offset: undefined }],
    ['the resting list not read whole', { pages: [failedPage()] }],
  ] as [string, SetupOptions][])('a round with no targets that is not done only because of the lists (%s) says what it waits for', async (_name, opts) => {
    const s = setup(opts);
    await s.run();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.lines).toEqual([WAITING(1)]);
    expect(s.lines[0]).not.toMatch(ROUND_LINE);
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.timers[0]?.ms).toBe(1000);
  });

  it('the waiting line is said once across two such rounds, with the wait still doubling', async () => {
    const s = setup({ ts: CAUGHT_UP_TS - 1 });
    await s.run();
    expect(s.lines).toEqual([WAITING(1)]);
    await s.fire();
    expect(s.lines).toEqual([WAITING(1)]);
    await s.fire();
    expect(s.lines).toEqual([WAITING(1)]);
    expect(s.timers.map((t) => t.ms)).toEqual([1000, 2000, 4000]);
    s.st.ts = CAUGHT_UP_TS;
    await s.fire();
    expect(s.lines).toEqual([WAITING(1), DONE]);
  });

  it('the round line is said again when targets come back, and the waiting line again when they are gone', async () => {
    const s = setup({ ts: CAUGHT_UP_TS - 1, batches: [by({ OA: 'refused' })] });
    await s.run();
    expect(s.lines).toEqual([WAITING(1)]);
    s.st.open = [unlisted('A')];
    await s.fire();
    expect(s.lines).toEqual([WAITING(1), ROUND(0, 1, 2)]);
    s.st.open = [];
    await s.fire();
    expect(s.lines).toEqual([WAITING(1), ROUND(0, 1, 2), WAITING(4)]);
  });

  it("a round with no targets but an unsettled order of improvedbroccoli's keeps the round line: the store is what it waits for", async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })], ts: CAUGHT_UP_TS - 1 });
    await s.run();
    expect(s.lines).toEqual([ROUND(0, 0, 1)]);
  });

  it('a round that cancelled something keeps the round line', async () => {
    const s = setup({ open: [unlisted('A')], ts: CAUGHT_UP_TS - 1 });
    await s.run();
    expect(s.lines).toEqual([ROUND(1, 0, 1)]);
  });

  it('the absent count is part of the counts: a change in it alone is said', async () => {
    const s = setup({
      open: [unlisted('A')],
      batches: [by({ OA: 'not-found' }), by({ OA: 'not-found' })],
      reads: { OA: { kind: 'not-found' } as OrderRead },
    });
    await s.run();
    expect(s.lines).toEqual([ROUND(0, 1, 1, 1)]);
    s.getOrder.mockImplementationOnce(() => Promise.resolve({ kind: 'failed', code: 'http-500' } as unknown as OrderRead));
    await s.fire();
    expect(s.lines).toEqual([ROUND(0, 1, 1, 1), ROUND(0, 1, 2)]);
  });
});

describe('stop', () => {
  it('while the next round is armed: the timer is cleared and a late firing runs nothing', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    const lines = s.lines.length;
    s.sweep.stop();
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.timers[0]?.cleared).toBe(true);
    s.timers[0]?.fn();
    await flush();
    expect(s.openOrders).toHaveBeenCalledTimes(1);
    expect(s.timers).toHaveLength(1);
    expect(s.lines.length).toBe(lines);
  });

  it('while a round waits for the list: no cancel, no step, no timer afterwards', async () => {
    const d = deferred<OrdersRead>();
    const s = setup({ open: [unlisted('A')], pages: [d] });
    s.sweep.start();
    await flush();
    const p = s.sweep.current();
    s.sweep.stop();
    expect(s.sweep.sweeping()).toBe(false);
    d.resolve(page([ord('OA', 'kA', 'TA')]));
    await flush();
    await p;
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.steps).toEqual([]);
    expect(s.timers).toHaveLength(0);
  });

  it('while a batch is out: its answer writes no step and arms no timer', async () => {
    const d = deferred<BatchCancelOutcome>();
    const s = setup({ open: [unlisted('A')], batches: [d] });
    s.sweep.start();
    await flush();
    expect(s.batchCancel).toHaveBeenCalledTimes(1);
    const p = s.sweep.current();
    s.sweep.stop();
    d.resolve(allCanceled([{ orderId: 'OA', marketTicker: 'TA' }]));
    await flush();
    await p;
    expect(s.steps).toEqual([]);
    expect(s.getOrder).not.toHaveBeenCalled();
    expect(s.timers).toHaveLength(0);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it('while a lookup is out: its answer writes no step', async () => {
    const d = deferred<OrderRead>();
    const s = setup({ open: [unlisted('A')], batches: [by({ OA: 'not-found' })] });
    // the lookup answers late: replace the fake's answer through a deferred read
    s.getOrder.mockImplementationOnce(() => d.promise);
    s.sweep.start();
    await flush();
    const p = s.sweep.current();
    s.sweep.stop();
    d.resolve(readOf(ord('OA', 'kA', 'TA', 'canceled')));
    await flush();
    await p;
    expect(s.steps).toEqual([]);
    expect(s.timers).toHaveLength(0);
  });

  it('is idempotent, and harmless before any start', async () => {
    const s = setup();
    s.sweep.stop();
    s.sweep.stop();
    expect(s.sweep.sweeping()).toBe(false);
    const t = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await t.run();
    t.sweep.stop();
    t.sweep.stop();
    expect(t.sweep.sweeping()).toBe(false);
    expect(t.sweep.current()).toBeUndefined();
  });
});

describe('the lines', () => {
  const SECRET = /secret|KXSECRETMKT|http-500|exchange_is_paused|invalid_parameters/i;

  it('are fixed phrases with counts only: no key, order ID, ticker or Kalshi text', async () => {
    const mk = (n: string): CommittedOrder => held({ key: `secret-key-${n}`, id: `ORD-SECRET-${n}`, ticker: 'KXSECRETMKT-26NOV' });
    const flows: SetupOptions[] = [
      { open: [mk('1')] }, // done
      { open: [mk('1'), mk('2')], batches: [by({ 'ORD-SECRET-2': 'refused' })] },
      { open: [mk('1')], batches: [{ kind: 'refused', status: 409, code: 'exchange_is_paused' }] },
      { open: [mk('1')], batches: [by({ 'ORD-SECRET-1': 'not-found' })], reads: { 'ORD-SECRET-1': { kind: 'failed', code: 'http-500' } as unknown as OrderRead } },
      { open: [mk('1')], pages: [failedPage()] },
      { open: [mk('1')], pages: [page([ord('ORD-SECRET-1', 'secret-key-1', 'KXSECRETMKT-26NOV')])] },
      { open: 'reject' },
    ];
    for (const f of flows) {
      const s = setup(f);
      await s.run();
      s.st.stopping = false;
      if (s.timers.length > 0) await s.fire(0);
      expect(s.lines.length).toBeGreaterThan(0);
      for (const line of s.lines) {
        expect(line).toMatch(/^kill switch: sweep: /);
        expect(line).not.toMatch(SECRET);
        expect(line).not.toMatch(/[A-Z0-9]{8,}/);
      }
    }
  });

  it('a throwing log harms nothing: the sweep goes on and ends', async () => {
    const s = setup({ throwLog: true, open: [unlisted('A')], batches: [by({ OA: 'refused' }), allCanceled] });
    await s.run();
    expect(s.pending()).toHaveLength(1);
    await s.fire();
    expect(s.steps).toHaveLength(1);
    expect(s.lines.at(-1)).toBe(DONE);
    expect(s.sweep.sweeping()).toBe(false);
  });
});

describe('the targets: what each source alone must still find (mutation survivors, step 9d-ii)', () => {
  it("a listed order whose client order ID is the key of a store order with no order ID yet (committed) is a target, and its step goes under that key", async () => {
    const s = setup({ open: [held({ key: 'kA', state: 'committed' })], pages: [page([ord('OA', 'kA', 'TA')])] });
    await s.run();
    expect(s.entryIds()).toEqual(['OA']);
    expect(s.steps).toEqual([{ orderKey: 'kA', kind: 'canceled', atMs: START_MS, count: 100, orderId: 'OA' }]);
    expect(s.lines).not.toContain(DONE);
  });

  it("a listed order whose order ID is a store order's, with another client order ID, is a target even when the store state is not accepted (found by order ID alone)", async () => {
    const s = setup({
      open: [held({ key: 'kB', id: 'OB', ticker: 'TB', state: 'unknown' })],
      pages: [page([ord('OB', 'zzz', 'TB')])],
    });
    await s.run();
    expect(s.entryIds()).toEqual(['OB']);
    expect(s.steps).toEqual([{ orderKey: 'kB', kind: 'canceled', atMs: START_MS, count: 100, orderId: 'OB' }]);
  });

  it("a store order of improvedbroccoli's that the list shows by order ID (client order ID another) keeps the sweep from done, though it was cancelled", async () => {
    const s = setup({ open: [held({ key: 'kB', id: 'OB', ticker: 'TB' })], pages: [page([ord('OB', 'zzz', 'TB')]), page([])] });
    await s.run();
    expect(s.entryIds()).toEqual(['OB']);
    expect(s.lines).toEqual([ROUND(1, 0, 1)]);
    expect(s.sweep.sweeping()).toBe(true);
    s.st.open = [];
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
  });

  it.each([['accepted'], ['cancel-asked']])('a %s store order with no order ID, or an empty one, is not a target: there is nothing to cancel it by', async (state) => {
    const s = setup({
      open: [held({ key: 'kX', ticker: 'TX', state }), held({ key: 'kY', id: '', ticker: 'TY', state }), unlisted('A')],
    });
    await s.run();
    expect(s.batchCalls).toHaveLength(1);
    expect(s.entryIds()).toEqual(['OA']);
  });

  it.each([[''], [undefined], [null]])('a store order, not listed, with no market (%s) is not a target', async (ticker) => {
    const row = { ...held({ key: 'kM', id: 'OM' }), ticker } as unknown as CommittedOrder;
    const s = setup({ open: [row, unlisted('A')] });
    await s.run();
    expect(s.batchCalls).toHaveLength(1);
    expect(s.entryIds()).toEqual(['OA']);
  });

  it('a listed order that is not resting is not looked at, whatever ties it to improvedbroccoli (a group main holds)', async () => {
    const s = setup({
      groups: ['g'],
      pages: [page([ord('OG', 'zzz', 'TG', 'canceled', 'g'), ord('OH', 'yyy', 'TH', 'executed', 'g')])],
    });
    await s.run();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.lines).toEqual([DONE]);
  });

  it("a listed order that is not resting is not looked at, though the store holds its key as improvedbroccoli's", async () => {
    const s = setup({
      open: [held({ key: 'kA', id: 'OK', ticker: 'TA', state: 'unknown' })],
      pages: [page([ord('OK', 'kA', 'TA', 'executed')])],
    });
    await s.run();
    expect(s.batchCancel).not.toHaveBeenCalled();
  });
});

describe('the list read: a list not read whole is never taken as complete (mutation survivors, step 9d-ii)', () => {
  it.each([
    ['a skipped order', (): PageStep[] => [page([], '', 1), page([])]],
    ['a rejected first page', (): PageStep[] => ['reject', page([])]],
    ['a rejected later page', (): PageStep[] => [page([], 'c1'), 'reject', page([])]],
    ['a cursor that is missing', (): PageStep[] => [{ kind: 'ok', orders: [], skipped: 0 } as unknown as OrdersRead, page([])]],
    ['a cursor that is null', (): PageStep[] => [{ kind: 'ok', orders: [], cursor: null, skipped: 0 } as unknown as OrdersRead, page([])]],
  ])('%s: nothing listed is still not done, the sweep says it waits, and a whole read later ends it', async (_name, pages) => {
    const s = setup({ pages: pages() });
    await s.run();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.lines).toEqual([WAITING(1)]);
    expect(s.sweep.sweeping()).toBe(true);
    expect(s.pending()).toHaveLength(1);
    await s.fire();
    expect(s.lines.at(-1)).toBe(DONE);
    expect(s.sweep.sweeping()).toBe(false);
  });
});

describe('a round cut by a stop or a halt (mutation survivors, step 9d-ii)', () => {
  it.each([['stop'], ['halt']] as const)('%s while Kalshi\'s timestamp is read: the round reads no list and cancels nothing', async (how) => {
    const d = deferred<number>();
    const s = setup({ open: [unlisted('A')] });
    s.userDataTimestamp.mockImplementationOnce(() => d.promise);
    s.sweep.start();
    await flush();
    s.sweep[how]();
    d.resolve(CAUGHT_UP_TS);
    await flush();
    expect(s.getOrders).not.toHaveBeenCalled();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.steps).toEqual([]);
    expect(s.timers).toHaveLength(0);
  });

  it.each([['stop'], ['halt']] as const)("%s while the store is asked for a key: the answer cancels nothing", async (how) => {
    const d = deferred<CommittedOrder | undefined>();
    const s = setup({ pages: [page([ord('OU', UUID_A, 'TU')])] });
    s.ledgerGetOrder.mockImplementationOnce(() => d.promise);
    s.sweep.start();
    await flush();
    expect(s.ledgerGetOrder).toHaveBeenCalledTimes(1);
    s.sweep[how]();
    d.resolve(held({ key: UUID_A, state: 'canceled' }));
    await flush();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.steps).toEqual([]);
    expect(s.timers).toHaveLength(0);
  });

  it.each([['stop'], ['halt']] as const)("%s while the store is read: nothing more is read, neither Kalshi's timestamp nor its list", async (how) => {
    const d = deferred<CommittedOrder[]>();
    const s = setup({ open: d });
    s.sweep.start();
    await flush();
    s.sweep[how]();
    d.resolve([unlisted('A')]);
    await flush();
    expect(s.userDataTimestamp).not.toHaveBeenCalled();
    expect(s.getOrders).not.toHaveBeenCalled();
    expect(s.batchCancel).not.toHaveBeenCalled();
  });

  it.each([['stop'], ['halt']] as const)('%s while the store is asked for a key on the first page: the next page is never read', async (how) => {
    const d = deferred<CommittedOrder | undefined>();
    const s = setup({ pages: [page([ord('OU', UUID_A, 'TU')], 'c2'), page([])] });
    s.ledgerGetOrder.mockImplementationOnce(() => d.promise);
    s.sweep.start();
    await flush();
    expect(s.getOrders).toHaveBeenCalledTimes(1);
    s.sweep[how]();
    d.resolve(held({ key: UUID_A, state: 'canceled' }));
    await flush();
    expect(s.getOrders).toHaveBeenCalledTimes(1);
    expect(s.batchCancel).not.toHaveBeenCalled();
  });

  it.each([['stop'], ['halt']] as const)('%s while the list is read, which then fails: the store\'s orders are not cancelled', async (how) => {
    // A read that throws leaves the paging loop by its break, with no look at a stop or a halt in it: the look after the loop must end the round
    // before the store's accepted order becomes a target.
    const d = deferred<OrdersRead>();
    const s = setup({ open: [unlisted('A')] });
    s.getOrders.mockImplementationOnce(() => d.promise);
    s.sweep.start();
    await flush();
    expect(s.getOrders).toHaveBeenCalledTimes(1);
    s.sweep[how]();
    d.reject(new Error('boom'));
    await flush();
    expect(s.batchCancel).not.toHaveBeenCalled();
    expect(s.steps).toEqual([]);
    expect(s.timers).toHaveLength(0);
  });

  it('a round that fails after a stop says no line and arms no timer', async () => {
    const d = deferred<CommittedOrder[]>();
    const s = setup({ open: d });
    s.sweep.start();
    await flush();
    const p = s.sweep.current();
    s.sweep.stop();
    d.reject(new Error('boom'));
    await flush();
    await p;
    expect(s.lines).toEqual([]);
    expect(s.timers).toHaveLength(0);
    expect(s.sweep.sweeping()).toBe(false);
  });
});

describe('the batch size, whatever batchSize() gives (mutation survivors, step 9d-ii)', () => {
  it.each([[0], [Number.NaN], [Number.POSITIVE_INFINITY], [-1], [0.5]])('a batchSize() of %s is made 1: one entry a batch, never an empty one', async (size) => {
    const s = setup({ size, open: ['A', 'B', 'C'].map(unlisted) });
    s.batchCancel.mockImplementation((entries: BatchCancelEntry[]) => {
      // an empty batch would go round for ever: end the press so the round ends instead
      if (entries.length === 0) s.st.stopping = false;
      return Promise.resolve(allCanceled(entries));
    });
    await s.run();
    expect(s.batchCancel.mock.calls.map((c) => c[0].length)).toEqual([1, 1, 1]);
    expect(s.lines).toEqual([DONE]);
  });

  it('a batchSize() that throws is 1: the entries go one at a time', async () => {
    const s = setup({ throwSize: true, open: ['A', 'B', 'C'].map(unlisted) });
    await s.run();
    expect(s.batchCalls.map((c) => c.entries.length)).toEqual([1, 1, 1]);
    expect(s.lines).toEqual([DONE]);
  });
});

describe('stopping() as the sweep reads it (mutation survivors, step 9d-ii)', () => {
  it('a stopping() that throws counts as stopping: the round runs and cancels', async () => {
    const s = setup({ throwStopping: true, open: [unlisted('A')] });
    await s.run();
    expect(s.entryIds()).toEqual(['OA']);
    expect(s.steps).toHaveLength(1);
    expect(s.lines).toEqual([DONE]);
    expect(s.lines).not.toContain(PRESS_ENDED);
  });

  it.each([[undefined], [null], [0], ['false'], ['']])('a stopping() of %j is not a plain false: it counts as stopping, and the round cancels', async (value) => {
    const s = setup({ open: [unlisted('A')] });
    s.st.stopping = value as unknown as boolean;
    await s.run();
    expect(s.entryIds()).toEqual(['OA']);
    expect(s.lines).toEqual([DONE]);
    expect(s.lines).not.toContain(PRESS_ENDED);
  });
});

describe("the caught-up read: what is not a measured clock or a finite timestamp is not caught up (mutation survivors, step 9d-ii)", () => {
  it.each([[Number.POSITIVE_INFINITY], ['99999999999999']])('a timestamp of %s is not a finite number: not caught up', async (ts) => {
    const s = setup({ ts: ts as unknown as number });
    await s.run();
    expect(s.lines).toEqual([WAITING(1)]);
    expect(s.sweep.sweeping()).toBe(true);
  });

  it.each([[Number.NEGATIVE_INFINITY], [Number.POSITIVE_INFINITY], [Number.NaN]])('an offset of %s is not a measured offset: not caught up, however late Kalshi is', async (offset) => {
    const s = setup({ offset, ts: CAUGHT_UP_TS + 1_000_000 });
    await s.run();
    expect(s.lines).toEqual([WAITING(1)]);
    expect(s.sweep.sweeping()).toBe(true);
  });

  it('an offsetMs() that throws is not measured (not 0): a timestamp that would meet the bar at offset 0 is not caught up', async () => {
    const s = setup({ throwOffset: true });
    await s.run();
    expect(s.lines).toEqual([WAITING(1)]);
    expect(s.sweep.sweeping()).toBe(true);
  });
});

describe('the answers it writes, and the next round it arms (mutation survivors, step 9d-ii)', () => {
  it('a record() that throws does not stop the round: every entry of the batch is still settled', async () => {
    const s = setup({ throwRecord: true, open: ['A', 'B'].map(unlisted) });
    await s.run();
    expect(s.record).toHaveBeenCalledTimes(2);
    expect(s.lines).toEqual([DONE]);
    expect(s.sweep.sweeping()).toBe(false);
  });

  it('a start after stop does nothing: no round, no timer, no line', async () => {
    const s = setup({ open: [unlisted('A')] });
    s.sweep.stop();
    s.sweep.start();
    await flush();
    expect(s.sweep.sweeping()).toBe(false);
    expect(s.sweep.current()).toBeUndefined();
    expect(s.openOrders).not.toHaveBeenCalled();
    expect(s.timers).toHaveLength(0);
    expect(s.lines).toEqual([]);
  });

  it('a setTimer that throws is tried again with the default timer: the sweep goes on and the next round runs', async () => {
    vi.useFakeTimers();
    try {
      const s = setup({ throwSetTimer: true, open: [held({ key: 'kC', state: 'committed' })] });
      await s.run();
      expect(s.sweep.sweeping()).toBe(true);
      expect(s.lines).toEqual([ROUND(0, 0, 1)]);
      expect(s.timers).toHaveLength(0);
      expect(s.openOrders).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      await flush();
      expect(s.openOrders).toHaveBeenCalledTimes(2);
      expect(s.sweep.sweeping()).toBe(true);
      s.sweep.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a round that cannot be armed by either timer ends the sweep and says so', async () => {
    vi.stubGlobal('setTimeout', () => {
      throw new Error('no timers');
    });
    try {
      const s = setup({ throwSetTimer: true, open: [held({ key: 'kC', state: 'committed' })] });
      await s.run();
      expect(s.lines).toEqual([ROUND(0, 0, 1), 'kill switch: sweep: the next round could not be armed, so the sweep stopped']);
      expect(s.sweep.sweeping()).toBe(false);
      expect(s.sweep.current()).toBeUndefined();
      expect(s.timers).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('nothing throws out', () => {
  it.each([
    ['setTimer', { throwSetTimer: true, open: [held({ key: 'kC', state: 'committed' })] }],
    ['record', { throwRecord: true, open: [unlisted('A')] }],
    ['offsetMs', { throwOffset: true }],
    ['batchSize', { throwSize: true, open: [unlisted('A')] }],
    ['stopping', { throwStopping: true }],
    ['log', { throwLog: true }],
    ['groupIds', { groups: 'throw', open: [unlisted('A')] }],
    ['ledger.getOrder', { rows: { [UUID_A]: 'reject' }, open: [unlisted('A')], pages: [page([ord('OU', UUID_A, 'TU')])] }],
  ] as [string, SetupOptions][])('a throwing %s', async (_name, opts) => {
    const s = setup(opts);
    expect(() => s.sweep.start()).not.toThrow();
    await expect(s.sweep.current() ?? Promise.resolve()).resolves.toBeUndefined();
    await flush();
    expect(() => s.sweep.sweeping()).not.toThrow();
    expect(() => s.sweep.nudge()).not.toThrow();
    expect(() => s.sweep.halt()).not.toThrow();
    expect(() => s.sweep.stop()).not.toThrow();
    expect(() => s.sweep.stop()).not.toThrow();
  });

  it('a timer callback that meets a throwing service does not throw', async () => {
    const s = setup({ open: [held({ key: 'kC', state: 'committed' })] });
    await s.run();
    s.st.open = 'sync-throw';
    const first = s.timers[0];
    if (first !== undefined) first.fired = true;
    expect(() => first?.fn()).not.toThrow();
    await flush();
    expect(s.pending()).toHaveLength(1);
    expect(s.timers[1]?.ms).toBe(2000);
    s.sweep.stop();
  });

  it('with no now, setTimer or clearTimer given, the sweep runs on the real clock and timers', async () => {
    const orders = {
      batchCancel: () => Promise.resolve(done([])),
      getOrder: () => Promise.resolve({ kind: 'not-found' } as OrderRead),
      getOrders: () => Promise.resolve(page([])),
    } as unknown as Pick<OrderClient, 'batchCancel' | 'getOrder' | 'getOrders'>;
    const lines: string[] = [];
    const ledger = { openOrders: () => Promise.resolve([]), getOrder: () => Promise.resolve(undefined) };
    const ready = createSweep({
      orders,
      ledger,
      groupIds: () => [],
      account: () => undefined,
      record: () => undefined,
      userDataTimestamp: () => Promise.resolve(Date.now() + 1_000_000),
      offsetMs: () => 0,
      batchSize: () => 10,
      stopping: () => true,
      log: (l) => lines.push(l),
    });
    ready.start();
    await ready.current();
    expect(lines).toEqual([DONE]);
    expect(ready.sweeping()).toBe(false);

    const waiting = createSweep({
      orders,
      ledger,
      groupIds: () => [],
      account: () => undefined,
      record: () => undefined,
      userDataTimestamp: () => Promise.resolve(0),
      offsetMs: () => 0,
      batchSize: () => 10,
      stopping: () => true,
      log: (l) => lines.push(l),
    });
    waiting.start();
    await waiting.current();
    expect(waiting.sweeping()).toBe(true);
    waiting.stop();
    expect(waiting.sweeping()).toBe(false);
  });
});
