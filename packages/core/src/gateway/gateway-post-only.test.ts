/**
 * Post-only as the owner's toggle (fluffyfiesta's decision 15 cut 4, fluffyfiesta's decision 26 point 4, fluffyfiesta's decision 28 point 4): a resting order goes post-only unless its intent
 * says exactly `postOnly: false`; one sent without post-only that crosses the book is placed, at its own limit, with no 3-tick check; the caps,
 * shard funding, never-flip and the exposure caps, the identical-order rule and the resend treat the toggle as the docs say (fluffyfiesta's decision 28 point 4's
 * bounds: past check 13 such an order meets every later check as any resting order does). Fail closed: only an explicit `false` drops post-only.
 */
import { describe, expect, it, vi } from 'vitest';
import type { KalshiOrder } from '../kalshi/orders';
import { maxOrderCost, maxOrderFee } from '../ledger/order-cost';
import { DAILY_CAP, IDENTICAL_WINDOW_MS, type GatewayOptions } from './gateway';
import { expectRefused, LINE_PLACED, MULTIPLIER, refusedLine, restingIntent, setup, type Harness, type Overrides } from './gateway-confirm-test-support';

const LINE_RESENT = 'gateway: an order was resent and placed';

/** A narrow book: bid 4900, ask 5100. */
function narrow(overrides: Overrides = {}): Harness {
  const h = setup(overrides);
  h.s.bestBid = 4900;
  h.s.bestAsk = 5100;
  return h;
}

/** Lets every promise chain that can run, run. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise<void>((r) => setImmediate(r));
};

/** Fires the oldest waiting lookup timer and lets the pass it starts run. */
async function fireLookup(h: Harness): Promise<void> {
  const waiting = h.s.timers.filter((t) => !t.cleared && !t.fired);
  expect(waiting.length).toBeGreaterThan(0);
  const t = waiting[0]!;
  t.fired = true;
  t.fn();
  await flush();
}

describe('postOnly: false, not crossing', () => {
  it('goes good-till-cancelled without post-only, cancelled on a pause, in the group, not reduce-only', async () => {
    const h = narrow();
    expect(await h.gateway.place(restingIntent({ price: 4800, postOnly: false }))).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.creates[0]?.request).toEqual({
      ticker: 'KXTEST-1',
      bookSide: 'bid',
      yesPrice: 4800,
      count: 100,
      timeInForce: 'good_till_canceled',
      postOnly: false,
      reduceOnly: false,
      cancelOrderOnPause: true,
      clientOrderId: 'key-1',
      subaccount: 0,
      orderGroupId: 'GRP1',
    });
    expect(h.s.commits[0]).toMatchObject({ immediateClose: false, yesPrice: 4800 });
    expect(h.s.logs).toEqual([LINE_PLACED]);
  });

  it('postOnly: false with close, take and closingOnly all false is not malformed: placed without post-only', async () => {
    const h = narrow();
    expect(await h.gateway.place(restingIntent({ price: 4800, postOnly: false, close: false, take: false, closingOnly: false }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]?.request).toMatchObject({ postOnly: false, timeInForce: 'good_till_canceled', cancelOrderOnPause: true });
  });
});

describe('postOnly: false, crossing: placed at its own limit, never would-cross, with no 3-tick check', () => {
  const cases = [
    ['a YES buy at the best ask (5100)', { price: 5100 }, 'bid', 5100],
    ['a YES buy far through the ask (9000, past any 3 ticks)', { price: 9000 }, 'bid', 9000],
    ['a YES sell at the best bid (4900)', { action: 'sell', price: 4900 }, 'ask', 4900],
    ['a YES sell far under the bid (1000)', { action: 'sell', price: 1000 }, 'ask', 1000],
    ['a NO buy at 51 cents (a YES ask at 4900, the best bid)', { side: 'no', price: 5100 }, 'ask', 4900],
  ] as const;
  it.each(cases)('%s', async (_name, over, bookSide, yesPrice) => {
    const h = narrow();
    expect(await h.gateway.place(restingIntent({ ...over, postOnly: false }))).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.creates[0]?.request).toMatchObject({
      bookSide,
      yesPrice,
      timeInForce: 'good_till_canceled',
      postOnly: false,
      reduceOnly: false,
      cancelOrderOnPause: true,
      orderGroupId: 'GRP1',
    });
    expect(h.s.logs).not.toContain(refusedLine('would-cross'));
    expect(h.s.logs).not.toContain(refusedLine('slippage'));
  });

  it('a crossed or locked book still refuses it book-not-live (the resting order fails closed on a book it cannot read)', async () => {
    const h = setup();
    h.s.bestBid = 5100;
    h.s.bestAsk = 5100;
    await expectRefused(h, restingIntent({ price: 5100, postOnly: false }), 'book-not-live');
  });
});

describe('post-only, crossing: would-cross', () => {
  it.each([
    ['explicit postOnly: true', { postOnly: true }],
    ['postOnly absent', {}],
  ])('%s', async (_name, over) => {
    const h = narrow();
    await expectRefused(h, restingIntent({ price: 5100, ...over }), 'would-cross');
    expect(h.s.keys).toBe(0);
  });

  it('explicit postOnly: true, not crossing: placed post-only', async () => {
    const h = narrow();
    expect(await h.gateway.place(restingIntent({ price: 4800, postOnly: true }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]?.request).toMatchObject({ postOnly: true, timeInForce: 'good_till_canceled', cancelOrderOnPause: true, orderGroupId: 'GRP1' });
  });
});

describe('a malformed postOnly', () => {
  it.each([
    ["the string 'false'", 'false'],
    ["the string 'true'", 'true'],
    ['0', 0],
    ['1', 1],
    ['null', null],
    ['an object', {}],
  ])('%s is malformed, even on a book it would not cross', async (_name, postOnly) => {
    const h = narrow();
    await expectRefused(h, restingIntent({ price: 4800, postOnly }), 'malformed');
  });

  const combos = [
    ['close', { close: true }],
    ['take', { take: true }],
    ['closingOnly', { closingOnly: true }],
  ] as const;
  describe.each(combos)('with %s true', (_flag, flag) => {
    it.each([true, false])('postOnly: %s is malformed', async (postOnly) => {
      const h = narrow();
      h.s.positions = { 'KXTEST-1': -100 }; // a held NO position, so a close or a put-back would otherwise be one
      await expectRefused(h, restingIntent({ price: 5100, ...flag, postOnly }), 'malformed');
    });
  });
});

describe('the caps count a crossing non-post-only order as a resting order, at its own limit', () => {
  // The same order (a YES buy at 6000) on two books: one it crosses (sent without post-only), one it does not (post-only).
  const books = [
    ['crossing, postOnly: false (ask 5100)', 5100, { postOnly: false }],
    ['not crossing, post-only (ask 7000)', 7000, {}],
  ] as const;
  const PRICE = 6000;
  const need = maxOrderCost('bid', PRICE, 100) + (maxOrderFee(MULTIPLIER, 'bid', PRICE, 100) ?? Number.NaN);

  it('the maximum cost is at the limit, not at the best ask', () => {
    expect(maxOrderCost('bid', PRICE, 100)).not.toBe(maxOrderCost('bid', 5100, 100));
    expect(Number.isSafeInteger(need)).toBe(true);
  });

  describe.each(books)('%s', (_name, ask, over) => {
    const book = (overrides: Overrides = {}): Harness => {
      const h = setup(overrides);
      h.s.bestBid = 4900;
      h.s.bestAsk = ask;
      return h;
    };

    it('2 contracts: per-order-cap', async () => {
      await expectRefused(book(), restingIntent({ price: PRICE, count: 200, ...over }), 'per-order-cap');
    });

    it('1 contract: placed, committed at its limit price', async () => {
      const h = book();
      expect(await h.gateway.place(restingIntent({ price: PRICE, ...over }))).toMatchObject({ kind: 'placed' });
      expect(h.s.commits[0]).toMatchObject({ yesPrice: PRICE, maxCost: maxOrderCost('bid', PRICE, 100), maxFee: maxOrderFee(MULTIPLIER, 'bid', PRICE, 100) });
      expect(h.s.creates[0]?.request.yesPrice).toBe(PRICE);
    });

    it("the day's cost exactly at the cap with it: placed", async () => {
      const h = book({ ledger: { dayCost: async () => DAILY_CAP - need } });
      expect(await h.gateway.place(restingIntent({ price: PRICE, ...over }))).toMatchObject({ kind: 'placed' });
    });

    it("the day's cost one unit past the cap with it: daily-cap", async () => {
      await expectRefused(book({ ledger: { dayCost: async () => DAILY_CAP - need + 1 } }), restingIntent({ price: PRICE, ...over }), 'daily-cap');
    });
  });
});

describe('the identical-order rule ignores the toggle', () => {
  const pairs = [
    ['postOnly: false, then absent', { postOnly: false }, {}],
    ['postOnly: false, then true', { postOnly: false }, { postOnly: true }],
    ['absent, then postOnly: false', {}, { postOnly: false }],
    ['postOnly: true, then false', { postOnly: true }, { postOnly: false }],
  ] as const;
  it.each(pairs)('%s, 4 s apart: identical', async (_name, first, second) => {
    const h = narrow();
    expect(await h.gateway.place(restingIntent({ price: 4800, ...first }))).toMatchObject({ kind: 'placed' });
    h.s.nowMs += IDENTICAL_WINDOW_MS - 1_000;
    expect(await h.gateway.place(restingIntent({ price: 4800, ...second }))).toEqual({ kind: 'refused', reason: 'identical' });
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.commits).toHaveLength(1);
  });
});

describe('a resend keeps the post-only it was sent with', () => {
  it('a non-post-only order that crossed is resent without post-only (and placed, not would-cross)', async () => {
    const h = narrow();
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(restingIntent({ price: 5100, postOnly: false }))).toEqual({ kind: 'unknown', orderKey: 'key-1' });
    h.s.nowMs += 3_000;
    await fireLookup(h);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]?.request).toMatchObject({ clientOrderId: 'key-1', yesPrice: 5100, postOnly: false, timeInForce: 'good_till_canceled', cancelOrderOnPause: true, orderGroupId: 'GRP1' });
    expect(h.s.logs).toContain(LINE_RESENT);
  });

  it('a non-post-only order that did not cross is resent without post-only', async () => {
    const h = narrow();
    h.s.queue.push({ kind: 'unknown' });
    await h.gateway.place(restingIntent({ price: 4800, postOnly: false }));
    h.s.nowMs += 3_000;
    await fireLookup(h);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]?.request).toMatchObject({ clientOrderId: 'key-1', postOnly: false });
  });

  it('an explicit post-only order is resent post-only', async () => {
    const h = narrow();
    h.s.queue.push({ kind: 'unknown' });
    await h.gateway.place(restingIntent({ price: 4800, postOnly: true }));
    h.s.nowMs += 3_000;
    await fireLookup(h);
    expect(h.s.creates).toHaveLength(2);
    expect(h.s.creates[1]?.request).toMatchObject({ clientOrderId: 'key-1', postOnly: true });
    expect(h.s.logs).toContain(LINE_RESENT);
  });

  it('an order whose key is not held as non-post-only is resent post-only, even while another key is', async () => {
    const h = narrow();
    // key-1: sent without post-only, and placed; key-2: postOnly absent, outcome unknown
    expect(await h.gateway.place(restingIntent({ price: 4700, postOnly: false }))).toMatchObject({ kind: 'placed', orderKey: 'key-1' });
    h.s.queue.push({ kind: 'unknown' });
    expect(await h.gateway.place(restingIntent({ price: 4800 }))).toEqual({ kind: 'unknown', orderKey: 'key-2' });
    h.s.nowMs += 3_000;
    await fireLookup(h);
    expect(h.s.creates).toHaveLength(3);
    expect(h.s.creates[2]?.request).toMatchObject({ clientOrderId: 'key-2', postOnly: true });
  });

  it('a post-only order resent onto a book it now crosses is refused would-cross: nothing sent again', async () => {
    const h = narrow();
    h.s.queue.push({ kind: 'unknown' });
    await h.gateway.place(restingIntent({ price: 5000 }));
    h.s.bestAsk = 5000; // the book moved: the bid of 5000 now reaches the ask
    h.s.nowMs += 3_000;
    await fireLookup(h);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.logs).toContain('gateway: a resend was refused (would-cross); it is tried again while the order is fresh');
  });
});

type Funding = NonNullable<GatewayOptions['funding']>;
type Assess = Awaited<ReturnType<Funding['assess']>>;
type Move = Awaited<ReturnType<Funding['moveFor']>>;

/** A funding stand-in: the answers `assess` and `moveFor` give in turn, the last one for every call after. */
function fakeFunding(assessAnswers: Assess[], moveAnswers: Move[] = [{ kind: 'moved' }]) {
  let a = 0;
  let m = 0;
  const assess = vi.fn<Funding['assess']>(async () => assessAnswers[Math.min(a++, assessAnswers.length - 1)]!);
  const moveFor = vi.fn<Funding['moveFor']>(async () => moveAnswers[Math.min(m++, moveAnswers.length - 1)]!);
  return { assess, moveFor, funding: { assess, moveFor } as Funding };
}

const LINE_WAITS = 'gateway: an order waits for cash to be moved to its shard';
const LINE_MOVED = 'gateway: cash was moved for an order; it is checked again';

describe('shard funding: a crossing postOnly: false order goes past check 13 to funding, asking for its cost and fee at its own limit', () => {
  // A YES buy at 6000 on the narrow book (ask 5100): it crosses, and is sent without post-only.
  const PRICE = 6000;
  const crossing = (): Record<string, unknown> => restingIntent({ price: PRICE, postOnly: false });
  const need = maxOrderCost('bid', PRICE, 100) + (maxOrderFee(MULTIPLIER, 'bid', PRICE, 100) ?? Number.NaN);
  const atAsk = maxOrderCost('bid', 5100, 100) + (maxOrderFee(MULTIPLIER, 'bid', 5100, 100) ?? Number.NaN);

  it('the figure at the limit is not the figure at the best ask', () => {
    expect(Number.isSafeInteger(need)).toBe(true);
    expect(need).not.toBe(atAsk);
  });

  it("a shard short of cash: the turn ends for the move ({ fund }), the cash is moved once for the order's maximum cost and fee, the whole gateway runs again, and the order is placed without post-only", async () => {
    const f = fakeFunding([{ kind: 'short' }, { kind: 'enough' }]);
    const h = narrow({ funding: f.funding });
    h.s.mono = 5_555;
    expect(await h.gateway.place(crossing())).toEqual({ kind: 'placed', orderKey: 'key-1', orderId: 'ORD1' });
    expect(f.assess).toHaveBeenCalledTimes(2);
    expect(f.assess).toHaveBeenNthCalledWith(1, { exchangeIndex: 0, account: 0, needMicro: need });
    expect(f.assess).toHaveBeenNthCalledWith(2, { exchangeIndex: 0, account: 0, needMicro: need });
    expect(f.moveFor).toHaveBeenCalledTimes(1);
    expect(f.moveFor).toHaveBeenCalledWith({ exchangeIndex: 0, account: 0, needMicro: need, startedMono: 5_555 });
    expect(h.s.commits).toHaveLength(1);
    expect(h.s.commits[0]!.maxCost + h.s.commits[0]!.maxFee).toBe(need);
    expect(h.s.creates).toHaveLength(1);
    expect(h.s.creates[0]?.request).toMatchObject({ yesPrice: PRICE, postOnly: false, timeInForce: 'good_till_canceled', cancelOrderOnPause: true, orderGroupId: 'GRP1' });
    expect(h.s.logs).toEqual([LINE_WAITS, LINE_MOVED, LINE_PLACED]);
  });

  it("'enough': placed without post-only, assess asked once for the figure at its limit, no move", async () => {
    const f = fakeFunding([{ kind: 'enough' }]);
    const h = narrow({ funding: f.funding });
    expect(await h.gateway.place(crossing())).toMatchObject({ kind: 'placed' });
    expect(f.assess).toHaveBeenCalledTimes(1);
    expect(f.assess).toHaveBeenCalledWith({ exchangeIndex: 0, account: 0, needMicro: need });
    expect(f.moveFor).not.toHaveBeenCalled();
    expect(h.s.creates[0]?.request).toMatchObject({ postOnly: false });
  });

  it.each(['funding-limit', 'funding-off', 'funding-paused'] as const)('assess refusing (%s) refuses its word: nothing committed or sent, no move', async (reason) => {
    const f = fakeFunding([{ kind: 'refused', reason }]);
    const h = narrow({ funding: f.funding });
    await expectRefused(h, crossing(), reason);
    expect(f.assess).toHaveBeenCalledTimes(1);
    expect(f.moveFor).not.toHaveBeenCalled();
    expect(h.s.logs).not.toContain(refusedLine('would-cross'));
  });

  it('the move refused (funding-source): refused its word, nothing committed or sent', async () => {
    const f = fakeFunding([{ kind: 'short' }], [{ kind: 'refused', reason: 'funding-source' }]);
    const h = narrow({ funding: f.funding });
    await expectRefused(h, crossing(), 'funding-source');
    expect(f.moveFor).toHaveBeenCalledTimes(1);
    expect(f.moveFor.mock.calls[0]![0].needMicro).toBe(need);
  });

  it('still short after the move: funding-short, never a second move', async () => {
    const f = fakeFunding([{ kind: 'short' }, { kind: 'short' }]);
    const h = narrow({ funding: f.funding });
    await expectRefused(h, crossing(), 'funding-short');
    expect(f.moveFor).toHaveBeenCalledTimes(1);
    expect(f.assess).toHaveBeenCalledTimes(2);
  });

  it('the same crossing order with post-only (absent) is refused would-cross before funding: assess is never asked', async () => {
    const f = fakeFunding([{ kind: 'short' }]);
    const h = narrow({ funding: f.funding });
    await expectRefused(h, restingIntent({ price: PRICE }), 'would-cross');
    expect(f.assess).not.toHaveBeenCalled();
    expect(f.moveFor).not.toHaveBeenCalled();
  });
});

/** A YES bid resting on Kalshi, listed in the account's and the event's orders. */
const restingBid = (orderId: string, ticker = 'KXTEST-1', remainingCount = 100): KalshiOrder => ({
  orderId,
  clientOrderId: '',
  ticker,
  bookSide: 'bid',
  status: 'resting',
  yesPrice: 100,
  fillCount: 0,
  remainingCount,
  initialCount: remainingCount,
});

describe('never-flip and the exposure caps: a crossing postOnly: false order is refused as any resting order is', () => {
  it('a YES buy against a held NO position of half a contract (it would pass the position): never-flip', async () => {
    const h = narrow();
    h.s.positions = { 'KXTEST-1': -50 };
    await expectRefused(h, restingIntent({ price: 5100, postOnly: false }), 'never-flip');
    expect(h.s.keys).toBe(0);
  });

  it('a YES buy against a held NO contract, with a YES bid of 1 already resting toward it: never-flip', async () => {
    const h = narrow();
    h.s.positions = { 'KXTEST-1': -100 };
    h.s.resting = [restingBid('O1')];
    await expectRefused(h, restingIntent({ price: 9000, postOnly: false }), 'never-flip');
  });

  it('the same YES buy against a held NO contract with nothing else toward it: placed without post-only (it brings the position to zero)', async () => {
    const h = narrow();
    h.s.positions = { 'KXTEST-1': -100 };
    expect(await h.gateway.place(restingIntent({ price: 9000, postOnly: false }))).toMatchObject({ kind: 'placed' });
    expect(h.s.creates[0]?.request).toMatchObject({ bookSide: 'bid', yesPrice: 9000, postOnly: false });
  });

  it('a YES buy on a market already at its cap (3 YES contracts held): market-cap', async () => {
    const h = narrow();
    h.s.positions = { 'KXTEST-1': 300 };
    await expectRefused(h, restingIntent({ price: 5100, postOnly: false }), 'market-cap');
  });

  it('a fourth open order (three resting in other events): open-orders-cap', async () => {
    const h = narrow();
    h.s.resting = [restingBid('O1', 'KXOTHER-1'), restingBid('O2', 'KXOTHER-2'), restingBid('O3', 'KXOTHER-3')];
    await expectRefused(h, restingIntent({ price: 5100, postOnly: false }), 'open-orders-cap');
  });
});
