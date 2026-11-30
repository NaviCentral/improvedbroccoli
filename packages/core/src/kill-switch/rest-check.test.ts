import { describe, expect, it, vi } from 'vitest';
import type { KalshiOrder, OrderClient, OrdersRead } from '../kalshi/orders';
import type { CommittedOrder } from '../ledger/types';
import {
  checkNothingRests,
  REST_CHECK_DEADLINE_MS,
  REST_CHECK_MAX_PAGES,
  REST_CHECK_PAGE_LIMIT,
  type RestCheckLedger,
} from './rest-check';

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

type PageStep = OrdersRead | 'reject' | 'sync-throw' | 'never' | Deferred<OrdersRead>;

const ord = (orderId: string, clientOrderId: string, status = 'resting', orderGroupId?: string): KalshiOrder =>
  ({ orderId, clientOrderId, status, orderGroupId }) as unknown as KalshiOrder;
const page = (orders: KalshiOrder[], cursor = '', skipped = 0): OrdersRead => ({ kind: 'ok', orders, cursor, skipped }) as unknown as OrdersRead;
const failedPage = (): OrdersRead => ({ kind: 'failed', code: 'http-500' }) as unknown as OrdersRead;
const held = (source: string, orderKey: string, orderId?: string): CommittedOrder =>
  ({ source, orderKey, orderId, ticker: 'T', status: 'resting' }) as unknown as CommittedOrder;

/** Lets every pending promise continuation run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

const P = 're-arm check: ';
const NONE = `${P}none of improvedbroccoli's orders rests on Kalshi`;
const SIMULATED = `${P}a simulated run sends no order, so none of improvedbroccoli's orders rests`;
const U = (why: string): string => `${P}could not be made (${why})`;
const RESTS = (n: number): string => `${P}${n} of improvedbroccoli's orders rest on Kalshi`;

interface SetupOptions {
  synthetic?: boolean;
  groups?: unknown;
  pages?: PageStep[];
  open?: CommittedOrder[] | 'reject' | 'sync-throw' | 'not-array';
  ready?: boolean | 'throw';
  noOrders?: boolean;
  noLedger?: boolean;
  throwLog?: boolean;
  throwSetTimer?: boolean;
  throwClearTimer?: boolean;
  maxPages?: number;
  deadlineMs?: number;
}

function setup(opts: SetupOptions = {}) {
  const events: string[] = [];
  const calls: unknown[] = [];
  const steps: PageStep[] = [...(opts.pages ?? [page([])])];
  const getOrders = vi.fn((args: unknown): Promise<OrdersRead> => {
    events.push('getOrders');
    calls.push(args);
    const step = steps.shift() ?? page([]);
    if (step === 'sync-throw') throw new Error('sync boom');
    if (step === 'reject') return Promise.reject(new Error('boom'));
    if (step === 'never') return new Promise<OrdersRead>(() => undefined);
    if ('promise' in step) return step.promise;
    return Promise.resolve(step);
  });
  const isReady = vi.fn((): boolean => {
    events.push('isReady');
    if (opts.ready === 'throw') throw new Error('ready boom');
    return opts.ready ?? true;
  });
  const openOrders = vi.fn((): Promise<CommittedOrder[]> => {
    events.push('openOrders');
    const open = opts.open ?? [];
    if (open === 'sync-throw') throw new Error('sync boom');
    if (open === 'reject') return Promise.reject(new Error('boom'));
    if (open === 'not-array') return Promise.resolve({} as unknown as CommittedOrder[]);
    return Promise.resolve(open);
  });
  const timers: Timer[] = [];
  const lines: string[] = [];
  const clearTimer = vi.fn((t: unknown): void => {
    if (opts.throwClearTimer) throw new Error('clearTimer boom');
    (t as Timer).cleared = true;
  });
  const run = (): Promise<string> =>
    checkNothingRests({
      synthetic: opts.synthetic ?? false,
      orders: opts.noOrders ? undefined : ({ getOrders } as unknown as Pick<OrderClient, 'getOrders'>),
      ledger: opts.noLedger ? undefined : ({ isReady, openOrders } as RestCheckLedger),
      groups: 'groups' in opts ? opts.groups : ['GRP1'],
      log: (line) => {
        lines.push(line);
        if (opts.throwLog) throw new Error('log boom');
      },
      maxPages: opts.maxPages,
      deadlineMs: opts.deadlineMs,
      setTimer: (fn, ms) => {
        if (opts.throwSetTimer) throw new Error('setTimer boom');
        const t: Timer = { fn, ms, cleared: false, fired: false };
        timers.push(t);
        return t;
      },
      clearTimer,
    });
  const fire = (t: Timer | undefined): void => {
    if (t === undefined) throw new Error('no timer to fire');
    t.fired = true;
    t.fn();
  };
  return { run, getOrders, isReady, openOrders, events, calls, timers, lines, clearTimer, fire };
}

describe('checkNothingRests: a simulated run', () => {
  it('answers none with the simulated line and reads neither the store nor Kalshi', async () => {
    const s = setup({ synthetic: true });
    expect(await s.run()).toBe('none');
    expect(s.lines).toEqual([SIMULATED]);
    expect(s.isReady).not.toHaveBeenCalled();
    expect(s.openOrders).not.toHaveBeenCalled();
    expect(s.getOrders).not.toHaveBeenCalled();
    expect(s.timers).toEqual([]);
  });

  it('answers none even with nothing to read from, and with a throwing logger', async () => {
    const s = setup({ synthetic: true, noOrders: true, noLedger: true, groups: 'nonsense', throwLog: true });
    expect(await s.run()).toBe('none');
    expect(s.lines).toEqual([SIMULATED]);
  });
});

describe('checkNothingRests: unchecked, from the request and the services', () => {
  const none = (s: ReturnType<typeof setup>): void => {
    expect(s.getOrders).not.toHaveBeenCalled();
    expect(s.openOrders).not.toHaveBeenCalled();
  };

  it.each([
    ['not an array (a string)', 'GRP1'],
    ['not an array (undefined)', undefined],
    ['not an array (an object)', { 0: 'GRP1' }],
    ['an entry that is a number', ['GRP1', 7]],
    ['an entry that is null', [null]],
    ['an entry that is an empty string', ['']],
    ['an entry with a space', ['GRP 1']],
    ['an entry with a slash', ['GRP/1']],
    ['an entry longer than 200 characters', ['A'.repeat(201)]],
  ])('groups %s: unchecked, nothing read', async (_name, groups) => {
    const s = setup({ groups });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U("main's order groups could not be read")]);
    none(s);
  });

  it('more than 100 groups: unchecked; exactly 100 is fine', async () => {
    const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `G${i}`);
    const over = setup({ groups: many(101) });
    expect(await over.run()).toBe('unchecked');
    expect(over.lines).toEqual([U("main's order groups could not be read")]);
    none(over);

    const exact = setup({ groups: many(100) });
    expect(await exact.run()).toBe('none');
    expect(exact.lines).toEqual([NONE]);
  });

  it('a group of 200 characters with the allowed characters is fine, and an empty list too', async () => {
    const s = setup({ groups: ['a-Z_9'.repeat(40)] });
    expect(await s.run()).toBe('none');
    const e = setup({ groups: [] });
    expect(await e.run()).toBe('none');
  });

  it('no order client: unchecked', async () => {
    const s = setup({ noOrders: true });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U('the order client is not available')]);
    none(s);
  });

  it('no ledger: unchecked', async () => {
    const s = setup({ noLedger: true });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U('the store is not ready')]);
    expect(s.getOrders).not.toHaveBeenCalled();
  });

  it('a store that is not ready: unchecked, no read', async () => {
    const s = setup({ ready: false });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U('the store is not ready')]);
    none(s);
  });

  it('isReady throwing: unchecked, never rejects', async () => {
    const s = setup({ ready: 'throw' });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U('it failed')]);
    none(s);
  });

  it.each([['reject' as const], ['sync-throw' as const], ['not-array' as const]])(
    'openOrders %s: unchecked, Kalshi not read',
    async (open) => {
      const s = setup({ open });
      expect(await s.run()).toBe('unchecked');
      expect(s.lines).toEqual([U("the store's open orders could not be read")]);
      expect(s.getOrders).not.toHaveBeenCalled();
    },
  );
});

describe('checkNothingRests: unchecked, from Kalshi', () => {
  it('a failed page', async () => {
    const s = setup({ pages: [failedPage()] });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U("Kalshi's resting orders could not be read")]);
  });

  it('a first page that held one of improvedbroccoli ends the check as rests: the failing second page is never read', async () => {
    const s = setup({ pages: [page([ord('O1', 'c1', 'resting', 'GRP1')], 'next'), failedPage()] });
    expect(await s.run()).toBe('rests');
    expect(s.lines).toEqual([RESTS(1)]);
    expect(s.calls).toHaveLength(1);
  });

  it.each([['reject' as const], ['sync-throw' as const]])('getOrders %s', async (step) => {
    const s = setup({ pages: [step] });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U("Kalshi's resting orders could not be read")]);
  });

  it('a page that skipped an order it could not read', async () => {
    const s = setup({ pages: [page([], '', 1)] });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U('an order Kalshi lists could not be read')]);
  });

  it('skipped orders win even when a improvedbroccoli order was found on the same page', async () => {
    const s = setup({ pages: [page([ord('O1', 'c1', 'resting', 'GRP1')], '', 2)] });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U('an order Kalshi lists could not be read')]);
  });

  it('a repeated cursor', async () => {
    const s = setup({ pages: [page([], 'a'), page([], 'a')] });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U("Kalshi's list repeated a page")]);
    expect(s.getOrders).toHaveBeenCalledTimes(2);
  });

  it('a cursor repeated after another one', async () => {
    const s = setup({ pages: [page([], 'a'), page([], 'b'), page([], 'a')] });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U("Kalshi's list repeated a page")]);
    expect(s.getOrders).toHaveBeenCalledTimes(3);
  });

  it('more pages than maxPages: unchecked, and no read past maxPages', async () => {
    const s = setup({ maxPages: 2, pages: [page([], 'a'), page([], 'b'), page([], 'c')] });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U('Kalshi lists more resting orders than improvedbroccoli reads')]);
    expect(s.getOrders).toHaveBeenCalledTimes(2);
  });

  it('exactly maxPages pages, the last with cursor "": fine', async () => {
    const s = setup({ maxPages: 2, pages: [page([], 'a'), page([], '')] });
    expect(await s.run()).toBe('none');
    expect(s.lines).toEqual([NONE]);
    expect(s.getOrders).toHaveBeenCalledTimes(2);
  });

  it('the default is 20 pages', async () => {
    expect(REST_CHECK_MAX_PAGES).toBe(20);
    const cursors = (n: number): OrdersRead[] => Array.from({ length: n }, (_, i) => page([], i === n - 1 ? '' : `c${i}`));
    const fits = setup({ pages: cursors(20) });
    expect(await fits.run()).toBe('none');
    expect(fits.getOrders).toHaveBeenCalledTimes(20);

    const over = setup({ pages: Array.from({ length: 21 }, (_, i) => page([], `c${i}`)) });
    expect(await over.run()).toBe('unchecked');
    expect(over.lines).toEqual([U('Kalshi lists more resting orders than improvedbroccoli reads')]);
    expect(over.getOrders).toHaveBeenCalledTimes(20);
  });
});

describe('checkNothingRests: the reads', () => {
  it('reads the store before Kalshi, and isReady before the store', async () => {
    const s = setup({ pages: [page([])] });
    await s.run();
    expect(s.events).toEqual(['isReady', 'openOrders', 'getOrders']);
  });

  it('asks for resting orders, 1,000 at a time, the first cursor undefined and then each page\'s cursor', async () => {
    expect(REST_CHECK_PAGE_LIMIT).toBe(1000);
    const s = setup({ pages: [page([], 'a'), page([], 'b'), page([], '')] });
    expect(await s.run()).toBe('none');
    expect(s.calls).toEqual([
      { status: 'resting', cursor: undefined, limit: 1000 },
      { status: 'resting', cursor: 'a', limit: 1000 },
      { status: 'resting', cursor: 'b', limit: 1000 },
    ]);
  });

  it('reads fresh at each check', async () => {
    const s = setup({ pages: [page([ord('O1', 'c1', 'resting', 'GRP1')]), page([])] });
    expect(await s.run()).toBe('rests');
    expect(await s.run()).toBe('none');
    expect(s.openOrders).toHaveBeenCalledTimes(2);
    expect(s.getOrders).toHaveBeenCalledTimes(2);
  });
});

describe('checkNothingRests: matching', () => {
  it('rests: a listed resting order carrying a group of the request', async () => {
    const s = setup({ groups: ['OTHER', 'GRP1'], pages: [page([ord('O1', 'x', 'resting', 'GRP1')])] });
    expect(await s.run()).toBe('rests');
    expect(s.lines).toEqual([RESTS(1)]);
  });

  it('rests: its client order ID is the key of an open order of improvedbroccoli in the store', async () => {
    const s = setup({ open: [held('improvedbroccoli', 'KEY1')], pages: [page([ord('O9', 'KEY1')])] });
    expect(await s.run()).toBe('rests');
    expect(s.lines).toEqual([RESTS(1)]);
  });

  it("rests: its order ID is an open order of improvedbroccoli's Kalshi order ID", async () => {
    const s = setup({ open: [held('improvedbroccoli', 'KEY1', 'KORD1')], pages: [page([ord('KORD1', 'unrelated')])] });
    expect(await s.run()).toBe('rests');
    expect(s.lines).toEqual([RESTS(1)]);
  });

  it('does not rest: the store order is from Kalshi (placed elsewhere), by key or by order ID', async () => {
    const s = setup({
      open: [held('kalshi', 'KEY1', 'KORD1')],
      pages: [page([ord('O1', 'KEY1'), ord('KORD1', 'other')])],
    });
    expect(await s.run()).toBe('none');
    expect(s.lines).toEqual([NONE]);
  });

  it('does not rest: nothing matches', async () => {
    const s = setup({
      open: [held('improvedbroccoli', 'KEY1', 'KORD1')],
      pages: [page([ord('O1', 'c1'), ord('O2', 'c2', 'resting', 'NOTMINE'), ord('O3', 'c3', 'resting', undefined)])],
    });
    expect(await s.run()).toBe('none');
    expect(s.lines).toEqual([NONE]);
  });

  it("does not rest: the listed order's status isn't resting, though it matches by group, key and ID", async () => {
    const s = setup({
      open: [held('improvedbroccoli', 'KEY1', 'KORD1')],
      pages: [
        page([
          ord('O1', 'x', 'executed', 'GRP1'),
          ord('O2', 'KEY1', 'canceled'),
          ord('KORD1', 'y', 'pending'),
        ]),
      ],
    });
    expect(await s.run()).toBe('none');
    expect(s.lines).toEqual([NONE]);
  });

  it("an open order of improvedbroccoli's that Kalshi doesn't list gives none", async () => {
    const s = setup({ open: [held('improvedbroccoli', 'KEY1', 'KORD1'), held('improvedbroccoli', 'KEY2')], pages: [page([])] });
    expect(await s.run()).toBe('none');
    expect(s.lines).toEqual([NONE]);
  });

  it("a store order of improvedbroccoli's without a Kalshi order ID matches by key only", async () => {
    const s = setup({ open: [held('improvedbroccoli', 'KEY1')], pages: [page([ord('undefined', 'nope')])] });
    expect(await s.run()).toBe('none');
    const m = setup({ open: [held('improvedbroccoli', 'KEY1')], pages: [page([ord('O1', 'KEY1')])] });
    expect(await m.run()).toBe('rests');
  });

  it('counts distinct order IDs on the page that ends the check: the same order twice counts once, and no later page is read', async () => {
    const s = setup({
      pages: [
        page([ord('O1', 'a', 'resting', 'GRP1'), ord('O2', 'b', 'resting', 'GRP1'), ord('O1', 'a', 'resting', 'GRP1')], 'p2'),
        page([ord('O3', 'c', 'resting', 'GRP1')], ''),
      ],
    });
    expect(await s.run()).toBe('rests');
    expect(s.lines).toEqual([RESTS(2)]);
    expect(s.calls).toHaveLength(1);
  });

  it('counts by Kalshi order ID, not by client order ID: two orders sharing a client order ID count 2', async () => {
    const s = setup({ pages: [page([ord('O1', 'same', 'resting', 'GRP1'), ord('O2', 'same', 'resting', 'GRP1')])] });
    expect(await s.run()).toBe('rests');
    expect(s.lines).toEqual([RESTS(2)]);
  });

  it('the same order matching by group and by key counts once', async () => {
    const s = setup({ open: [held('improvedbroccoli', 'KEY1', 'O1')], pages: [page([ord('O1', 'KEY1', 'resting', 'GRP1')])] });
    expect(await s.run()).toBe('rests');
    expect(s.lines).toEqual([RESTS(1)]);
  });

  it('finds an order of improvedbroccoli on a later page', async () => {
    const s = setup({ pages: [page([ord('O1', 'c1')], 'p2'), page([ord('O2', 'c2', 'resting', 'GRP1')], '')] });
    expect(await s.run()).toBe('rests');
    expect(s.lines).toEqual([RESTS(1)]);
  });
});

describe('checkNothingRests: the deadline', () => {
  it('a list that never answers gives unchecked with "it took too long" when the timer fires (default 20,000 ms)', async () => {
    expect(REST_CHECK_DEADLINE_MS).toBe(20_000);
    const s = setup({ pages: ['never'] });
    const p = s.run();
    await flush();
    expect(s.timers).toHaveLength(1);
    expect(s.timers[0]?.ms).toBe(20_000);
    expect(s.lines).toEqual([]);
    s.fire(s.timers[0]);
    expect(await p).toBe('unchecked');
    expect(s.lines).toEqual([U('it took too long')]);
  });

  it('uses deadlineMs when given', async () => {
    const s = setup({ pages: ['never'], deadlineMs: 1234 });
    const p = s.run();
    await flush();
    expect(s.timers[0]?.ms).toBe(1234);
    s.fire(s.timers[0]);
    expect(await p).toBe('unchecked');
    expect(s.lines).toEqual([U('it took too long')]);
  });

  it('after the deadline a late page writes no further line and asks for no more pages', async () => {
    const d = deferred<OrdersRead>();
    const s = setup({ pages: [d], groups: ['GRP1'] });
    const p = s.run();
    await flush();
    s.fire(s.timers[0]);
    expect(await p).toBe('unchecked');
    d.resolve(page([ord('O1', 'c', 'resting', 'GRP1')], 'more'));
    await flush();
    expect(s.lines).toEqual([U('it took too long')]);
    expect(s.getOrders).toHaveBeenCalledTimes(1);
  });

  it('a first page answered after the deadline, with a next cursor, is not followed: the second page is never asked for', async () => {
    const d = deferred<OrdersRead>();
    const s = setup({ pages: [d] });
    const p = s.run();
    await flush();
    s.fire(s.timers[0]);
    expect(await p).toBe('unchecked');
    d.resolve(page([ord('O1', 'c1')], 'p2'));
    await flush();
    await flush();
    expect(s.getOrders).toHaveBeenCalledTimes(1);
    expect(s.lines).toEqual([U('it took too long')]);
  });

  it('after the deadline a late failure or rejection writes no further line', async () => {
    const d = deferred<OrdersRead>();
    const s = setup({ pages: [d] });
    const p = s.run();
    await flush();
    s.fire(s.timers[0]);
    expect(await p).toBe('unchecked');
    d.reject(new Error('late boom'));
    await flush();
    expect(s.lines).toEqual([U('it took too long')]);

    const d2 = deferred<OrdersRead>();
    const s2 = setup({ pages: [d2] });
    const p2 = s2.run();
    await flush();
    s2.fire(s2.timers[0]);
    expect(await p2).toBe('unchecked');
    d2.resolve(failedPage());
    await flush();
    expect(s2.lines).toEqual([U('it took too long')]);
  });

  it('the timer is cleared when the check answers first', async () => {
    const s = setup({ pages: [page([])] });
    expect(await s.run()).toBe('none');
    expect(s.timers).toHaveLength(1);
    expect(s.timers[0]?.cleared).toBe(true);
    expect(s.clearTimer).toHaveBeenCalledTimes(1);
    expect(s.clearTimer).toHaveBeenCalledWith(s.timers[0]);
    expect(s.lines).toEqual([NONE]);
  });

  it('the timer is cleared when the check answers unchecked or rests first', async () => {
    const a = setup({ pages: [failedPage()] });
    expect(await a.run()).toBe('unchecked');
    expect(a.timers[0]?.cleared).toBe(true);
    const b = setup({ pages: [page([ord('O1', 'c', 'resting', 'GRP1')])] });
    expect(await b.run()).toBe('rests');
    expect(b.timers[0]?.cleared).toBe(true);
  });

  it('a setTimer that throws still lets the check answer, and nothing is cleared', async () => {
    const s = setup({ throwSetTimer: true, pages: [page([ord('O1', 'c', 'resting', 'GRP1')])] });
    expect(await s.run()).toBe('rests');
    expect(s.lines).toEqual([RESTS(1)]);
    expect(s.clearTimer).not.toHaveBeenCalled();
  });

  it('a clearTimer that throws harms nothing', async () => {
    const s = setup({ throwClearTimer: true });
    expect(await s.run()).toBe('none');
    expect(s.lines).toEqual([NONE]);
  });

  it('uses the real timers when none are given, and clears them', async () => {
    const lines: string[] = [];
    const out = await checkNothingRests({
      synthetic: false,
      orders: { getOrders: () => Promise.resolve(page([])) } as unknown as Pick<OrderClient, 'getOrders'>,
      ledger: { isReady: () => true, openOrders: () => Promise.resolve([]) },
      groups: ['GRP1'],
      log: (l) => lines.push(l),
    });
    expect(out).toBe('none');
    expect(lines).toEqual([NONE]);
  });

  it('the default timer waits the real deadline: a page answering after about 20 ms still gives none', async () => {
    const lines: string[] = [];
    const out = await checkNothingRests({
      synthetic: false,
      orders: {
        getOrders: () => new Promise<OrdersRead>((resolve) => setTimeout(() => resolve(page([])), 20)),
      } as unknown as Pick<OrderClient, 'getOrders'>,
      ledger: { isReady: () => true, openOrders: () => Promise.resolve([]) },
      groups: ['GRP1'],
      log: (l) => lines.push(l),
    });
    expect(out).toBe('none');
    expect(lines).toEqual([NONE]);
  });

  it('the default clear stops the real timer: an answer given at once leaves no "took too long" line later', async () => {
    const lines: string[] = [];
    const out = await checkNothingRests({
      synthetic: false,
      orders: { getOrders: () => Promise.resolve(page([])) } as unknown as Pick<OrderClient, 'getOrders'>,
      ledger: { isReady: () => true, openOrders: () => Promise.resolve([]) },
      groups: ['GRP1'],
      log: (l) => lines.push(l),
      deadlineMs: 30,
    });
    expect(out).toBe('none');
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(lines).toEqual([NONE]);
  });
});

describe('checkNothingRests: a logger that throws, and never rejecting', () => {
  it('a throwing logger harms no answer', async () => {
    const none = setup({ throwLog: true });
    expect(await none.run()).toBe('none');
    const rests = setup({ throwLog: true, pages: [page([ord('O1', 'c', 'resting', 'GRP1')])] });
    expect(await rests.run()).toBe('rests');
    const unchecked = setup({ throwLog: true, pages: [failedPage()] });
    expect(await unchecked.run()).toBe('unchecked');
    expect(unchecked.lines).toEqual([U("Kalshi's resting orders could not be read")]);
  });

  it('a throwing logger does not stop the deadline from answering', async () => {
    const s = setup({ throwLog: true, pages: ['never'] });
    const p = s.run();
    await flush();
    s.fire(s.timers[0]);
    expect(await p).toBe('unchecked');
    expect(s.lines).toEqual([U('it took too long')]);
  });

  it('never rejects, whatever the services do', async () => {
    const cases: SetupOptions[] = [
      { ready: 'throw' },
      { open: 'reject' },
      { open: 'sync-throw' },
      { open: 'not-array' },
      { pages: ['reject'] },
      { pages: ['sync-throw'] },
      { groups: 12 },
      { noOrders: true },
      { noLedger: true },
      { throwLog: true, throwSetTimer: true, throwClearTimer: true, pages: ['reject'] },
    ];
    for (const c of cases) {
      const s = setup(c);
      await expect(s.run()).resolves.toBe('unchecked');
    }
  });

  it('a malformed page (an ok page without orders) is unchecked, not a rejection', async () => {
    const s = setup({ pages: [{ kind: 'ok', cursor: '', skipped: 0 } as unknown as OrdersRead] });
    expect(await s.run()).toBe('unchecked');
    expect(s.lines).toEqual([U('it failed')]);
  });
});
