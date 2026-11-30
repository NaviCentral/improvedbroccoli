import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseExactDecimal } from '../kalshi/decimal';
import type { KalshiOrder } from '../kalshi/orders';
import { maxOrderCost, maxOrderFee } from '../ledger/order-cost';
import type { MarketFee } from '../ledger/order-fee';
import type { CommittedOrder } from '../ledger/types';
import { FILL_MARGIN_MS } from '../gateway/gateway';
import { createShardCash, FEE_CACHE_MS, FEE_PARALLEL, VIEW_MAX_AGE_MS, type ShardCashDeps } from './shard-cash';

const D = 1_000_000;
const ONE = parseExactDecimal('1')!;
const T0 = 1_800_000_000_000;

const fee: MarketFee = { eventTicker: 'EV', largestSince: () => ONE };

function resting(over: Partial<KalshiOrder> = {}): KalshiOrder {
  return {
    orderId: 'o1',
    clientOrderId: 'c1',
    ticker: 'KXTEST-26NOV30-T50',
    bookSide: 'bid',
    status: 'resting',
    yesPrice: 4000,
    fillCount: 0,
    remainingCount: 100,
    initialCount: 100,
    exchangeIndex: 2,
    ...over,
  };
}

function inflight(over: Partial<CommittedOrder> = {}): CommittedOrder {
  return {
    orderKey: 'k1',
    source: 'ticket',
    subaccount: 0,
    ticker: 'KXTEST-26NOV30-T50',
    eventTicker: 'EV',
    bookSide: 'bid',
    yesPrice: 4000,
    count: 100,
    immediateClose: false,
    maxCost: 400_000,
    maxFee: 20_000,
    localDate: '2026-11-23',
    committedAtMs: T0,
    state: 'committed',
    stateAtMs: T0,
    countedCost: 400_000,
    countedFee: 20_000,
    largestPaid: 4000,
    largestCount: 100,
    ...over,
  } as CommittedOrder;
}

interface World {
  now: number;
  cash: Record<number, number | Error | 'bad'>;
  list: KalshiOrder[] | undefined | Error;
  open: CommittedOrder[] | Error;
  fees: Record<string, MarketFee | undefined>;
  pendingOut: Record<number, number | Error>;
  prios: { balance: string[]; list: string[]; fee: string[] };
  lastFill: number | undefined | 'throws';
  balanceCalls: number[];
  listCalls: number;
  feeCalls: string[];
  logs: string[];
}

function setup(over: Partial<World> = {}) {
  const w: World = { now: T0, cash: { 2: 50 * D, 3: 50 * D }, list: [], open: [], fees: {}, pendingOut: {}, prios: { balance: [], list: [], fee: [] }, lastFill: undefined, balanceCalls: [], listCalls: 0, feeCalls: [], logs: [], ...over };
  const deps: ShardCashDeps = {
    async balance(s, priority) {
      w.balanceCalls.push(s);
      w.prios.balance.push(priority);
      const v = w.cash[s];
      if (v instanceof Error) throw v;
      if (v === 'bad') return 1.5;
      return v as number;
    },
    async restingOrders(priority) {
      w.listCalls += 1;
      w.prios.list.push(priority);
      if (w.list instanceof Error) throw w.list;
      return w.list;
    },
    async openOrders() {
      if (w.open instanceof Error) throw w.open;
      return w.open;
    },
    async feeOf(t, priority) {
      w.feeCalls.push(t);
      w.prios.fee.push(priority);
      return t in w.fees ? w.fees[t] : fee;
    },
    async pendingOutMicro(s) {
      const v = w.pendingOut[s] ?? 0;
      if (v instanceof Error) throw v;
      return v;
    },
    lastFillMs() {
      if (w.lastFill === 'throws') throw new Error('x');
      return w.lastFill;
    },
    now: () => w.now,
    log: (l) => w.logs.push(l),
  };
  return { w, cash: createShardCash(deps) };
}

const feeOfBid = maxOrderFee(ONE, 'bid', 4000, 100)!;

afterEach(() => vi.useRealTimers());

describe('available cash: cash minus holds', () => {
  it('is the cash when nothing holds it', async () => {
    const { cash } = setup();
    expect(await cash.available(2)).toEqual({ kind: 'ok', cashMicro: 50 * D, holdsMicro: 0, availableMicro: 50 * D, readAtMs: T0 });
  });

  it('holds a resting bid at its cost plus its largest fee, on its own shard only', async () => {
    const { cash } = setup({ list: [resting()] });
    const own = await cash.available(2);
    expect(own).toMatchObject({ kind: 'ok', holdsMicro: maxOrderCost('bid', 4000, 100) + feeOfBid, availableMicro: 50 * D - 400_000 - feeOfBid });
    expect(await cash.available(3)).toMatchObject({ kind: 'ok', holdsMicro: 0, availableMicro: 50 * D });
  });

  it('holds a resting ask at its NO cost plus its largest fee', async () => {
    const { cash } = setup({ list: [resting({ bookSide: 'ask', yesPrice: 3000, remainingCount: 250 })] });
    const f = maxOrderFee(ONE, 'ask', 3000, 250)!;
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 7000 * 250 + f });
  });

  it('adds up several orders of the shard and leaves another shard\'s out', async () => {
    const { cash } = setup({ list: [resting(), resting({ orderId: 'o2', clientOrderId: 'c2', exchangeIndex: 3 }), resting({ orderId: 'o3', clientOrderId: 'c3' })] });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 2 * (400_000 + feeOfBid) });
    expect(await cash.available(3)).toMatchObject({ kind: 'ok', holdsMicro: 400_000 + feeOfBid });
  });

  it('does not hold for an order that is not resting', async () => {
    const { cash } = setup({ list: [resting({ status: 'executed', remainingCount: 0 }), resting({ orderId: 'o2', clientOrderId: 'c2', remainingCount: 0 })] });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 0 });
  });

  it('looks up each ticker\'s fee once per read', async () => {
    const { w, cash } = setup({ list: [resting(), resting({ orderId: 'o2', clientOrderId: 'c2' })] });
    await cash.available(2);
    expect(w.feeCalls).toEqual(['KXTEST-26NOV30-T50']);
  });

  it('can be negative when the holds are more than the cash', async () => {
    const { cash } = setup({ cash: { 2: 100_000 }, list: [resting()] });
    const r = await cash.available(2);
    expect(r).toMatchObject({ kind: 'ok', cashMicro: 100_000 });
    expect(r.kind === 'ok' && r.availableMicro).toBeLessThan(0);
  });
});

describe('what makes every shard unreadable', () => {
  it('a resting order with no shard', async () => {
    const { cash } = setup({ list: [resting({ exchangeIndex: undefined })] });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
    expect(await cash.available(3)).toEqual({ kind: 'unreadable' });
  });

  it('an unknown fee, even for an order of another shard', async () => {
    const { cash } = setup({ list: [resting({ exchangeIndex: 3 })], fees: { 'KXTEST-26NOV30-T50': undefined } });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
  });

  it('a fee that has no largest multiplier', async () => {
    const { cash } = setup({ list: [resting()], fees: { 'KXTEST-26NOV30-T50': { eventTicker: 'EV', largestSince: () => undefined } } });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
  });

  it('a fee lookup that rejects', async () => {
    const { w, cash } = setup({ list: [resting()] });
    w.fees = {};
    const bad = createShardCash({ ...depsOf(w), feeOf: () => Promise.reject(new Error('x')) });
    expect(await bad.available(2)).toEqual({ kind: 'unreadable' });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok' });
  });

  it('a bound that can\'t be computed (a price outside the book)', async () => {
    const { cash } = setup({ list: [resting({ yesPrice: 0 })] });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
  });

  it('a fee bound beyond a safe integer', async () => {
    const huge = parseExactDecimal('99999999999999999')!;
    const { cash } = setup({ list: [resting()], fees: { 'KXTEST-26NOV30-T50': { eventTicker: 'EV', largestSince: () => huge } } });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
  });

  it('a resting list that was not read whole', async () => {
    const { cash } = setup({ list: undefined });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
  });

  it('a resting list that rejects', async () => {
    const { cash } = setup({ list: new Error('x') });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
  });

  it('an open-orders read that rejects', async () => {
    const { cash } = setup({ open: new Error('x') });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
  });

  it('a balance read that rejects', async () => {
    const { cash } = setup({ cash: { 2: new Error('x') } });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
  });

  it.each([['a fraction', 'bad'], ['NaN', NaN], ['a number beyond a safe integer', 2 ** 60], ['Infinity', Infinity], ['negative', -1]])('a balance that is %s', async (_n, v) => {
    const { cash } = setup({ cash: { 2: v as number | 'bad' } });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
  });

  it('a balance that does not answer in 20 s', async () => {
    vi.useFakeTimers();
    const { w } = setup();
    const slow = createShardCash({ ...depsOf(w), balance: () => new Promise<number>(() => undefined) });
    const p = slow.available(2);
    await vi.advanceTimersByTimeAsync(19_999);
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual({ kind: 'unreadable' });
  });

  it('never throws and logs only a fixed phrase', async () => {
    const { w, cash } = setup({ cash: { 2: new Error('secret 123456 KXTEST') } });
    await cash.available(2);
    expect(w.logs).toEqual(["funding: a shard's cash could not be read"]);
  });
});

describe('improvedbroccoli\'s in-flight orders', () => {
  it('count on every shard at countedCost + countedFee when Kalshi\'s list lacks them', async () => {
    const { cash } = setup({ open: [inflight({ countedCost: 500_000, countedFee: 30_000 })] });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 530_000 });
    expect(await cash.available(3)).toMatchObject({ kind: 'ok', holdsMicro: 530_000 });
  });

  it('count once when Kalshi\'s list has the order (by its client order ID)', async () => {
    const { cash } = setup({ list: [resting({ clientOrderId: 'k1' })], open: [inflight()] });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 400_000 + feeOfBid });
    expect(await cash.available(3)).toMatchObject({ kind: 'ok', holdsMicro: 0 });
  });

  it.each(['refused', 'canceled', 'executed'] as const)('are not counted once %s', async (state) => {
    const { cash } = setup({ open: [inflight({ state })] });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 0 });
  });

  it.each(['committed', 'accepted', 'unknown', 'cancel-asked'] as const)('are counted while %s', async (state) => {
    const { cash } = setup({ open: [inflight({ state })] });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 420_000 });
  });

  it('an order whose counted figures are not safe integers makes the read unreadable', async () => {
    const { cash } = setup({ open: [inflight({ countedFee: 1.5 })] });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
  });
});

describe('the cached view', () => {
  it('is reused when younger than 30 s and read after the last fill plus the margin', async () => {
    const { w, cash } = setup({ lastFill: T0 - FILL_MARGIN_MS });
    await cash.available(2);
    w.now = T0 + VIEW_MAX_AGE_MS - 1;
    await cash.available(2);
    expect(w.balanceCalls).toEqual([2]);
  });

  it('is read again at 30 s', async () => {
    const { w, cash } = setup();
    await cash.available(2);
    w.now = T0 + VIEW_MAX_AGE_MS;
    expect(await cash.available(2)).toMatchObject({ readAtMs: T0 + VIEW_MAX_AGE_MS });
    expect(w.balanceCalls).toEqual([2, 2]);
  });

  it('is read again when a fill came after it was read (within the margin of it)', async () => {
    const { w, cash } = setup();
    await cash.available(2);
    w.lastFill = T0 - 1; // read at T0 is not after the fill + margin
    w.now = T0 + 5_000;
    await cash.available(2);
    expect(w.balanceCalls).toEqual([2, 2]);
  });

  it('is kept for a fill from before the read by exactly the margin', async () => {
    const { w, cash } = setup({ lastFill: T0 - FILL_MARGIN_MS });
    await cash.available(2);
    w.now = T0 + 1;
    await cash.available(2);
    expect(w.balanceCalls).toEqual([2]);
  });

  it('is read again when the last fill\'s time can\'t be read', async () => {
    const { w, cash } = setup();
    await cash.available(2);
    w.lastFill = 'throws';
    await cash.available(2);
    expect(w.balanceCalls).toEqual([2, 2]);
  });

  it('is read again when the clock went back', async () => {
    const { w, cash } = setup();
    await cash.available(2);
    w.now = T0 - 1;
    await cash.available(2);
    expect(w.balanceCalls).toEqual([2, 2]);
  });

  it('is per shard', async () => {
    const { w, cash } = setup();
    await cash.available(2);
    await cash.available(3);
    expect(w.balanceCalls).toEqual([2, 3]);
  });

  it('is never kept from an unreadable read', async () => {
    const { w, cash } = setup({ list: undefined });
    await cash.available(2);
    w.list = [];
    expect(await cash.available(2)).toMatchObject({ kind: 'ok' });
    expect(w.listCalls).toBe(2); // the list is read again; the balance that did read is still good
    expect(w.balanceCalls).toEqual([2]);
  });

  it('fresh always reads, and the new view then serves plain asks', async () => {
    const { w, cash } = setup();
    await cash.available(2);
    w.cash[2] = 40 * D;
    expect(await cash.available(2, { fresh: true })).toMatchObject({ cashMicro: 40 * D });
    expect(await cash.available(2)).toMatchObject({ cashMicro: 40 * D });
    expect(w.balanceCalls).toEqual([2, 2]);
  });

  it('invalidate drops one shard\'s view, or all', async () => {
    const { w, cash } = setup();
    await cash.available(2);
    await cash.available(3);
    cash.invalidate(2);
    await cash.available(2);
    await cash.available(3);
    expect(w.balanceCalls).toEqual([2, 3, 2]);
    cash.invalidate();
    await cash.available(2);
    await cash.available(3);
    expect(w.balanceCalls).toEqual([2, 3, 2, 2, 3]);
  });

  it('a read in flight when invalidate is called is not kept', async () => {
    const { w, cash } = setup();
    const first = cash.available(2);
    cash.invalidate(2);
    await first;
    await cash.available(2);
    expect(w.balanceCalls).toEqual([2, 2]);
  });

  it('a read after a fill waits out the margin before it starts', async () => {
    vi.useFakeTimers();
    const { w, cash } = setup({ lastFill: T0 - 200 });
    const p = cash.available(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(w.balanceCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(FILL_MARGIN_MS - 200);
    expect(w.balanceCalls).toEqual([2]);
    expect(await p).toMatchObject({ kind: 'ok' });
  });
});

describe('concurrent asks', () => {
  it('share one read of a shard', async () => {
    const { w, cash } = setup({ list: [resting()] });
    const [a, b, c] = await Promise.all([cash.available(2), cash.available(2), cash.available(2)]);
    expect(w.balanceCalls).toEqual([2]);
    expect(w.listCalls).toBe(1);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it('a fresh ask does not join a read begun before it', async () => {
    const { w, cash } = setup();
    const plain = cash.available(2);
    const fresh = cash.available(2, { fresh: true });
    await Promise.all([plain, fresh]);
    expect(w.balanceCalls).toEqual([2, 2]);
  });
});

describe("the store's parts are read on every call", () => {
  it('two back-to-back orders each needing 60% of the cash: the second sees the first, with no Kalshi read between', async () => {
    const { w, cash } = setup({ cash: { 2: 100 * D } });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', availableMicro: 100 * D });
    // The first order is committed after the cached read.
    w.open = [inflight({ countedCost: 60 * D, countedFee: 0 })];
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 60 * D, availableMicro: 40 * D });
    expect(w.balanceCalls).toEqual([2]);
    expect(w.listCalls).toBe(1);
  });

  it('a move out of a shard is counted at once, with no Kalshi read', async () => {
    const { w, cash } = setup();
    await cash.available(2);
    w.pendingOut[2] = 20 * D;
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', cashMicro: 50 * D, holdsMicro: 20 * D, availableMicro: 30 * D });
    expect(await cash.available(3)).toMatchObject({ kind: 'ok', holdsMicro: 0 });
    expect(w.balanceCalls).toEqual([2, 3]);
  });

  it('a move out adds to the resting holds and the in-flight orders', async () => {
    const { w, cash } = setup({ list: [resting()], open: [inflight()], pendingOut: { 2: 5 * D } });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 400_000 + feeOfBid + 420_000 + 5 * D });
    expect(w.logs).toEqual([]);
  });

  it('an order of the store whose Kalshi order ID is in the list is counted once, not as in flight', async () => {
    const { cash } = setup({ list: [resting({ orderId: 'abc', clientOrderId: 'zzz' })], open: [inflight({ orderKey: 'k9', orderId: 'abc' })] });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 400_000 + feeOfBid });
    expect(await cash.available(3)).toMatchObject({ kind: 'ok', holdsMicro: 0 });
  });

  it('a `kalshi:` order of the list is counted once; one of an unlisted ID is in flight', async () => {
    const { cash } = setup({
      list: [resting({ orderId: 'abc', clientOrderId: 'zzz' })],
      open: [inflight({ orderKey: 'kalshi:abc' }), inflight({ orderKey: 'kalshi:other', countedCost: 100_000, countedFee: 0 })],
    });
    expect(await cash.available(2)).toMatchObject({ kind: 'ok', holdsMicro: 400_000 + feeOfBid + 100_000 });
    expect(await cash.available(3)).toMatchObject({ kind: 'ok', holdsMicro: 100_000 });
  });

  it.each([
    ['rejects', new Error('x')],
    ['is a fraction', 1.5],
    ['is negative', -1],
    ['is NaN', NaN],
  ])('a pending-out read that %s makes the shard unreadable', async (_n, v) => {
    const { w, cash } = setup({ pendingOut: { 2: v as number | Error } });
    expect(await cash.available(2)).toEqual({ kind: 'unreadable' });
    expect(await cash.available(3)).toMatchObject({ kind: 'ok' });
    expect(w.logs).toEqual(["funding: a shard's cash could not be read"]);
  });
});

describe('one shared resting snapshot and the fee reads', () => {
  it('three shards share one resting-list read and one fee read', async () => {
    const { w, cash } = setup({ cash: { 0: 10 * D, 2: 50 * D, 3: 50 * D }, list: [resting(), resting({ orderId: 'o2', clientOrderId: 'c2', exchangeIndex: 3 })] });
    const reads = await Promise.all([cash.available(2), cash.available(3), cash.available(0)]);
    expect(reads.every((r) => r.kind === 'ok')).toBe(true);
    expect(w.listCalls).toBe(1);
    expect(w.feeCalls).toEqual(['KXTEST-26NOV30-T50']);
    expect([...w.balanceCalls].sort()).toEqual([0, 2, 3]);
  });

  it('a fee is reused within 60 s and read again after', async () => {
    const { w, cash } = setup({ list: [resting()] });
    await cash.available(2, { fresh: true });
    w.now = T0 + FEE_CACHE_MS - 1;
    await cash.available(2, { fresh: true });
    expect(w.feeCalls.length).toBe(1);
    w.now = T0 + FEE_CACHE_MS;
    await cash.available(2, { fresh: true });
    expect(w.feeCalls.length).toBe(2);
  });

  it('an unknown fee is not kept: the next read asks again', async () => {
    const { w, cash } = setup({ list: [resting()], fees: { 'KXTEST-26NOV30-T50': undefined } });
    expect(await cash.available(2, { fresh: true })).toEqual({ kind: 'unreadable' });
    delete w.fees['KXTEST-26NOV30-T50'];
    expect(await cash.available(2, { fresh: true })).toMatchObject({ kind: 'ok' });
    expect(w.feeCalls.length).toBe(2);
  });

  it('at most 4 fee reads run at once', async () => {
    const { w } = setup({ list: Array.from({ length: 9 }, (_v, i) => resting({ orderId: `o${i}`, clientOrderId: `c${i}`, ticker: `KXTEST-26NOV30-T${i}` })) });
    let active = 0;
    let peak = 0;
    const release: Array<() => void> = [];
    const cash = createShardCash({
      ...depsOf(w),
      feeOf: () => {
        active += 1;
        peak = Math.max(peak, active);
        return new Promise<MarketFee>((r) =>
          release.push(() => {
            active -= 1;
            r(fee);
          }),
        );
      },
    });
    const p = cash.available(2);
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 0));
    expect(active).toBe(FEE_PARALLEL);
    while (release.length > 0) {
      release.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(await p).toMatchObject({ kind: 'ok' });
    expect(peak).toBe(FEE_PARALLEL);
  });
});

describe('the read priority', () => {
  it('is orders by default, and background when asked, on every Kalshi read', async () => {
    const { w, cash } = setup({ list: [resting()] });
    await cash.available(2);
    expect(w.prios).toEqual({ balance: ['orders'], list: ['orders'], fee: ['orders'] });
    w.now = T0 + FEE_CACHE_MS;
    w.prios = { balance: [], list: [], fee: [] };
    await cash.available(2, { fresh: true, background: true });
    expect(w.prios).toEqual({ balance: ['background'], list: ['background'], fee: ['background'] });
  });

  it('an orders ask does not join a background read in flight', async () => {
    const { w, cash } = setup();
    const bg = cash.available(2, { background: true });
    const orders = cash.available(2);
    await Promise.all([bg, orders]);
    expect(w.prios.balance).toEqual(['background', 'orders']);
  });
});

/** The deps of a world, for a test that swaps one of them. */
function depsOf(w: World): ShardCashDeps {
  return {
    balance: async (s) => {
      const v = w.cash[s];
      if (v instanceof Error) throw v;
      return v as number;
    },
    restingOrders: async () => (w.list instanceof Error ? Promise.reject(w.list) : w.list),
    openOrders: async () => (w.open instanceof Error ? Promise.reject(w.open) : w.open),
    feeOf: async () => fee,
    pendingOutMicro: async () => 0,
    lastFillMs: () => undefined,
    now: () => w.now,
    log: () => undefined,
  };
}
