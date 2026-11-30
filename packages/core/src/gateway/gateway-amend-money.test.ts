/**
 * A move's money (fluffyfiesta's decision 29 point 1; gateway.ts, "A move"): the amended row it commits, written and awaited before the amend is sent; a move to
 * a lower price freeing nothing; the day's cost counting only the raise, and the caps' lift skipping the daily cap; an ask's raise judged by the
 * price paid; the fee priced from the order's commit on; the row's date; the store's answers to the row; the book (`would-cross`,
 * `book-not-live`); and the identical-order rule, both ways.
 */
import { describe, expect, it } from 'vitest';
import type { OrderStepInput, OrderStepResult } from '../ledger/types';
import { maxOrderCost, maxOrderFee } from '../ledger/order-cost';
import { DAILY_CAP, IDENTICAL_WINDOW_MS } from './gateway';
import { kalshiOrder, KEY, moveIntent, moveSetup, expectMoveRefused, type MoveOverrides } from './gateway-amend-test-support';
import { DATE, MULTIPLIER, NOW, refusedLine, restingIntent } from './gateway-confirm-test-support';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
};

const fee = (bookSide: 'bid' | 'ask', yesPrice: number, count = 100): number => {
  const f = maxOrderFee(MULTIPLIER, bookSide, yesPrice, count);
  if (f === undefined) throw new Error('test setup: the fee did not price');
  return f;
};

/** The amended row as the gateway should write it, for an order of `count` at `yesPrice` (the largest it has had). */
const row = (bookSide: 'bid' | 'ask', yesPrice: number, over: Partial<OrderStepInput> = {}): OrderStepInput => ({
  orderKey: KEY,
  kind: 'amended',
  atMs: NOW,
  yesPrice,
  count: 100,
  maxCost: maxOrderCost(bookSide, yesPrice, 100),
  maxFee: fee(bookSide, yesPrice),
  localDate: DATE,
  ...over,
});

const AMENDED = { kind: 'amended', orderKey: KEY };

/** The day's cost a move of the stored bid from 40 to 45 cents adds: the cost and fee at 45 over those at 40. */
const RISE = maxOrderCost('bid', 4500, 100) + fee('bid', 4500) - (maxOrderCost('bid', 4000, 100) + fee('bid', 4000));

/** The stored order as an ask: YES 60 cents, so 40 cents paid a contract; the book wide enough that it doesn't cross. */
const ASK: MoveOverrides = { order: { bookSide: 'ask', yesPrice: 6000 }, onKalshi: { bookSide: 'ask', yesPrice: 6000 } };
const askSetup = (over: MoveOverrides = {}) => {
  const h = moveSetup({ ...ASK, ...over });
  h.s.bestBid = 4000;
  h.s.bestAsk = 7000;
  return h;
};

describe('the commit of a move is the amended row, awaited before the amend is sent', () => {
  it('a YES bid moved from 40 to 45 cents writes exactly one row: the new price at its count, its cost and fee there, today', async () => {
    const h = moveSetup();
    expect(await h.gateway.amend(moveIntent({ price: 4500 }))).toEqual(AMENDED);
    expect(h.m.rows).toEqual([row('bid', 4500)]);
    expect(h.m.amends.map((a) => a.request.yesPrice)).toEqual([4500]);
  });

  it('no amend is sent while the row is still being written; once it is, the amend goes', async () => {
    const rows: OrderStepInput[] = [];
    let release: ((r: OrderStepResult) => void) | undefined;
    const h = moveSetup({
      ledger: {
        addOrderStep: (r) => {
          rows.push(r);
          return new Promise<OrderStepResult>((resolve) => {
            release = resolve;
          });
        },
      },
    });
    const result = h.gateway.amend(moveIntent({ price: 4500 }));
    await flush();
    expect(rows).toEqual([row('bid', 4500)]);
    expect(h.m.amends).toEqual([]);
    release?.('added');
    expect(await result).toEqual(AMENDED);
    expect(h.m.amends.map((a) => a.request.yesPrice)).toEqual([4500]);
  });
});

describe('a move to a lower price frees nothing', () => {
  it('40 to 35 cents and back to 40: each row is at 40 cents, nothing is counted again, and both go with the day at the cap', async () => {
    const h = moveSetup({ ledger: { dayCost: async () => DAILY_CAP } });
    const before = h.s.orders.get(KEY);

    expect(await h.gateway.amend(moveIntent({ price: 3500 }))).toEqual(AMENDED);
    expect(h.m.rows).toEqual([row('bid', 4000)]);
    expect(h.m.amends.map((a) => a.request.yesPrice)).toEqual([3500]);
    // The store answered `repeat` (the row raises nothing): what it counts is as it was.
    expect(h.s.orders.get(KEY)).toEqual(before);

    h.m.onKalshi = kalshiOrder({ yesPrice: 3500 });
    expect(await h.gateway.amend(moveIntent({ price: 4000 }))).toEqual(AMENDED);
    expect(h.m.rows).toEqual([row('bid', 4000), row('bid', 4000)]);
    expect(h.m.amends.map((a) => a.request.yesPrice)).toEqual([3500, 4000]);
    expect(h.s.orders.get(KEY)).toEqual(before);
  });
});

describe('the day\'s cost adds only the raise', () => {
  it('the raise fits under the cap exactly: the move goes', async () => {
    const h = moveSetup({ ledger: { dayCost: async () => DAILY_CAP - RISE } });
    expect(await h.gateway.amend(moveIntent({ price: 4500 }))).toEqual(AMENDED);
    expect(h.m.rows).toEqual([row('bid', 4500)]);
  });

  it('a millionth of a dollar more: daily-cap, with no row and no amend', async () => {
    const h = moveSetup({ ledger: { dayCost: async () => DAILY_CAP - RISE + 1 } });
    await expectMoveRefused(h, moveIntent({ price: 4500 }), 'daily-cap');
  });

  it('the order\'s own committed cost is not added again: a new order of the same cost is refused, the move is not', async () => {
    const h = moveSetup({ ledger: { dayCost: async () => DAILY_CAP - RISE } });
    expect(await h.gateway.place(restingIntent({ price: 4500 }))).toEqual({ kind: 'refused', reason: 'daily-cap' });
    expect(h.s.logs).toContain(refusedLine('daily-cap'));
    expect(h.s.commits).toEqual([]);
    expect(await h.gateway.amend(moveIntent({ price: 4500 }))).toEqual(AMENDED);
    expect(h.m.rows).toEqual([row('bid', 4500)]);
  });

  it('with the caps lifted the daily cap is skipped: the day at the cap, the move goes, and its row is still written', async () => {
    const h = moveSetup({ capsLifted: () => true, ledger: { dayCost: async () => DAILY_CAP } });
    expect(await h.gateway.amend(moveIntent({ price: 4500 }))).toEqual(AMENDED);
    expect(h.m.rows).toEqual([row('bid', 4500)]);
  });
});

describe('an ask is raised by the price it pays at its limit', () => {
  it.each([
    ['given as its YES price, 55 cents', moveIntent({ price: 5500 })],
  ])('an ask moved from YES 60 to YES 55 cents (40 to 45 paid), %s: a raise, its row at YES 55 cents and the ask\'s cost there', async (_name, intent) => {
    const h = askSetup();
    expect(await h.gateway.amend(intent)).toEqual(AMENDED);
    expect(h.m.rows).toEqual([row('ask', 5500)]);
    expect(h.m.amends.map((a) => [a.request.bookSide, a.request.yesPrice])).toEqual([['ask', 5500]]);
  });
});

describe('the fee is priced from the order\'s commit on', () => {
  it('the fee\'s largest multiplier is asked since the stored commit time, not now', async () => {
    const since: number[] = [];
    const h = moveSetup({
      feeOf: async () => ({
        eventTicker: 'KXTEST',
        largestSince: (ms: number) => {
          since.push(ms);
          return MULTIPLIER;
        },
      }),
    });
    expect(await h.gateway.amend(moveIntent({ price: 4500 }))).toEqual(AMENDED);
    expect(since).toEqual([NOW - 60_000]);
  });
});

describe('the row\'s date', () => {
  it.each([
    ['today, with nothing later in the store', undefined, DATE, DATE],
    ['the store\'s latest date when it is later than today', '2026-11-19', DATE, '2026-11-19'],
    ['the order\'s own date when it is later than both', '2026-11-19', '2026-11-20', '2026-11-20'],
  ] as const)('is %s', async (_name, latest, orderDate, expected) => {
    const asked: string[] = [];
    const h = moveSetup({
      order: { localDate: orderDate },
      ledger: {
        latestLocalDate: async () => latest,
        dayCost: async (date: string) => {
          asked.push(date);
          return 0;
        },
      },
    });
    expect(await h.gateway.amend(moveIntent({ price: 4500 }))).toEqual(AMENDED);
    expect(h.m.rows).toEqual([row('bid', 4500, { localDate: expected })]);
    // The raise is judged against the same day it is counted in.
    expect(asked).toEqual([expected]);
  });
});

describe('the store\'s answers to the row', () => {
  it.each([
    ['a throw', new Error('the store failed'), 'store-failed'],
    ['not-committed', 'not-committed', 'store-failed'],
    ['other-order-id', 'other-order-id', 'store-failed'],
    ['after-end', 'after-end', 'not-resting'],
  ] as const)('%s: %s, no amend sent, and the next move is not amend-pending', async (_name, answer, reason) => {
    const h = moveSetup();
    h.m.rowAnswer = answer;
    expect(await h.gateway.amend(moveIntent({ price: 4500 }))).toEqual({ kind: 'refused', reason });
    expect(h.m.rows).toHaveLength(1);
    expect(h.m.amends).toEqual([]);

    h.m.rowAnswer = undefined;
    expect(await h.gateway.amend(moveIntent({ price: 4500 }))).toEqual(AMENDED);
    expect(h.m.amends).toHaveLength(1);
  });
});

describe('the book', () => {
  it.each([
    ['to the best ask', 5100],
    ['above the best ask', 5200],
  ])('a bid moved %s: would-cross', async (_name, price) => {
    const h = moveSetup();
    h.s.bestAsk = 5100;
    await expectMoveRefused(h, moveIntent({ price }), 'would-cross');
  });

  it.each([
    ['to the best bid', 4000],
    ['below the best bid', 3900],
  ])('an ask moved %s: would-cross', async (_name, yesPrice) => {
    const h = askSetup();
    await expectMoveRefused(h, moveIntent({ price: yesPrice }), 'would-cross');
  });

  it('a book whose sides cross each other: book-not-live', async () => {
    const h = moveSetup();
    h.s.bestBid = 5200;
    h.s.bestAsk = 5100;
    await expectMoveRefused(h, moveIntent({ price: 4500 }), 'book-not-live');
  });
});

describe('the identical-order rule', () => {
  it('a new order placed within 5 s makes a move of the stored order to the same market, side, price and count identical', async () => {
    const h = moveSetup();
    expect((await h.gateway.place(restingIntent({ ticker: 'KXTEST-1', price: 4500, count: 100 }))).kind).toBe('placed');
    await expectMoveRefused(h, moveIntent({ price: 4500, count: 100 }), 'identical');
  });

  it('after a move to 45 cents, a new order of the same market, side, price and count within 5 s is identical', async () => {
    const h = moveSetup();
    expect(await h.gateway.amend(moveIntent({ price: 4500 }))).toEqual(AMENDED);
    expect(await h.gateway.place(restingIntent({ price: 4500 }))).toEqual({ kind: 'refused', reason: 'identical' });
    expect(h.s.commits).toEqual([]);
    expect(h.s.creates).toEqual([]);
  });

  it('5 s after the move, it is not', async () => {
    const h = moveSetup();
    expect(await h.gateway.amend(moveIntent({ price: 4500 }))).toEqual(AMENDED);
    h.s.nowMs += IDENTICAL_WINDOW_MS;
    expect((await h.gateway.place(restingIntent({ price: 4500 }))).kind).toBe('placed');
    expect(h.s.creates).toHaveLength(1);
  });
});
