import { describe, expect, it } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { CreateOutcome } from '../kalshi/orders';
import type { Market } from '../kalshi/types';
import type { MarketFee } from '../ledger/order-fee';
import type { OrderCommitInput, OrderCommitResult } from '../ledger/types';
import { createGateway, DAILY_CAP, FEED_SILENCE_LIMIT_MS, type GatewayBook, type GatewayLedger, type GatewayOptions, type GatewayRefusal } from './gateway';

/**
 * The live-feed guard's private and book halves (check 8), the book's guard again at check 11, and a resting order facing no band there (decision
 * 15, cut 3; fluffyfiesta's decision 28 point 3) but still refused on a book that can't be read, and 11's place between the daily cap (10) and the identical-order
 * rule (12), through `place` (step 9c-ii, KaDesk's decision 41; docs/order-entry.md). The rest of the checks are in gateway-checks.test.ts.
 */

const MULTIPLIER: ExactDecimal = (() => {
  const m = parseExactDecimal('0.07');
  if (m === null) throw new Error('test setup: the multiplier did not parse');
  return m;
})();

const NOW = 1_800_000_000_000;
const TODAY = '2026-11-18';
const KEY = '11111111-2222-4333-8444-555555555555';

/** A YES buy at 50 cents; the usual book is 40 to 60 cents, so it neither crosses the book nor reaches either side. */
const GOOD = { ticker: 'KXTEST-1', side: 'yes', action: 'buy', price: 5000, count: 100 } as const;

function marketOf(ticker: string, extra: Record<string, unknown> = {}): Market {
  return { ticker, eventTicker: 'KXTEST', status: 'active', exchangeIndex: 0, exchangeIndexGiven: true, priceRanges: [{ start: 0, end: 10000, step: 100 }], ...extra } as unknown as Market;
}

const bookOf = (extra: Partial<GatewayBook> = {}): GatewayBook => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 4000, bestAsk: 6000, ...extra });

type Overrides = Partial<Omit<GatewayOptions, 'ledger'>> & { ledger?: Partial<GatewayLedger> };

function setup(overrides: Overrides = {}) {
  const commits: OrderCommitInput[] = [];
  const logs: string[] = [];
  const created: unknown[] = [];
  const recorded: unknown[] = [];
  /** What was read, in order: 'book', 'market', 'private-silent'. */
  const events: string[] = [];
  const bookCalls: string[] = [];
  const marketCalls: string[] = [];
  const placed: CreateOutcome = { kind: 'placed', orderId: 'order-1', fillCount: 0, remainingCount: 100, tsMs: NOW };
  const state = { now: NOW, stopping: false, groupId: 'group-1' as string | undefined, lastPrice: null as number | null | undefined };
  const ledgerStandIn: GatewayLedger = {
    isReady: () => true,
    commitOrder: (input): Promise<OrderCommitResult> => {
      commits.push(input);
      return Promise.resolve('committed');
    },
    dayCost: () => Promise.resolve(0),
    latestLocalDate: () => Promise.resolve(undefined),
    getOrder: () => Promise.resolve(undefined),
    openOrders: () => Promise.resolve([]),
    ...overrides.ledger,
  };
  const { ledger: _ledger, ...rest } = overrides;
  void _ledger;
  const options: GatewayOptions = {
    environment: 'production',
    synthetic: false,
    orders: {
      create: (r) => {
        created.push(r);
        return Promise.resolve(placed);
      },
      cancel: () => Promise.resolve({ kind: 'unknown' }),
      getOrders: () => Promise.resolve({ kind: 'ok', orders: [], cursor: '', skipped: 0 }),
    },
    stopping: { isStopping: () => state.stopping, onChange: () => () => undefined },
    tradingLocked: () => false,
    groups: { orderGroupId: () => state.groupId, hasGroup: () => state.groupId !== undefined && state.groupId !== '', onOrderRefused: () => undefined },
    ledger: ledgerStandIn,
    steps: { record: (s) => void recorded.push(s) },
    ordersChecked: () => true,
    privateLive: () => true,
    privateSilentMs: () => 0,
    book: (t) => {
      bookCalls.push(t);
      events.push('book');
      return bookOf();
    },
    market: (t) => {
      marketCalls.push(t);
      events.push('market');
      return Promise.resolve(marketOf(t, state.lastPrice === undefined ? {} : { lastPrice: state.lastPrice }));
    },
    feeOf: (): Promise<MarketFee | undefined> => Promise.resolve({ eventTicker: 'KXTEST', largestSince: () => MULTIPLIER }),
    portfolio: { positions: () => Promise.resolve({ markets: [], events: [] }), userDataTimestamp: () => Promise.resolve(NOW + 60_000) },
    account: () => 0,
    exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: true, shards: [] }),
    netting: () => Promise.resolve([{ exchangeIndex: null, enabled: false }]),
    clock: { offsetMs: () => 0, kalshiNow: () => NOW },
    lastFillMs: () => undefined,
    log: (l) => void logs.push(l),
    now: () => state.now,
    localDate: () => TODAY,
    newOrderKey: () => KEY,
    ...rest,
  };
  return { gateway: createGateway(options), events, commits, logs, created, recorded, bookCalls, marketCalls, state };
}

const refusedLine = (reason: string): string => `gateway: an order was refused (${reason})`;

/** A refusal: the exact result and line, and nothing committed or sent. */
async function expectRefused(s: ReturnType<typeof setup>, intent: unknown, reason: GatewayRefusal): Promise<void> {
  expect(await s.gateway.place(intent)).toEqual({ kind: 'refused', reason });
  expect(s.logs).toEqual([refusedLine(reason)]);
  expect(s.created).toEqual([]);
  expect(s.recorded).toEqual([]);
  expect(s.commits).toEqual([]);
}

/** A book read that gives `first` the first time (check 8) and `later` every time after (check 11, and any after it). */
function bookThen(first: () => GatewayBook | undefined, later: () => GatewayBook | undefined): { book: GatewayOptions['book']; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    book: (t) => {
      calls.push(t);
      return calls.length === 1 ? first() : later();
    },
  };
}

describe('check 8, the private feed: down', () => {
  it('refuses when privateLive is not exactly true', async () => {
    for (const live of [false, undefined, null, 1, 'true', 0] as unknown[]) {
      const s = setup({ privateLive: () => live as boolean });
      await expectRefused(s, GOOD, 'private-feed-down');
      expect(s.marketCalls).toEqual([]);
      expect(s.bookCalls).toEqual([]);
    }
  });

  it('refuses when privateLive throws', async () => {
    const s = setup({
      privateLive: () => {
        throw new Error('boom');
      },
    });
    await expectRefused(s, GOOD, 'private-feed-down');
  });

  it('refuses private-feed-down, not stale, when it is not live and its silence is also bad', async () => {
    const s = setup({ privateLive: () => false, privateSilentMs: () => 99_999 });
    await expectRefused(s, GOOD, 'private-feed-down');
  });

  it('refuses private-feed-down when privateSilentMs throws', async () => {
    const s = setup({
      privateSilentMs: () => {
        throw new Error('boom');
      },
    });
    await expectRefused(s, GOOD, 'private-feed-down');
    expect(s.marketCalls).toEqual([]);
  });
});

describe('check 8, the private feed: stale', () => {
  it('the limit is 30 s', () => {
    expect(FEED_SILENCE_LIMIT_MS).toBe(30_000);
  });

  for (const ms of [0, 1, 29_999, 30_000]) {
    it(`passes with a silence of ${ms} ms`, async () => {
      const s = setup({ privateSilentMs: () => ms });
      expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    });
  }

  for (const [name, ms] of [
    ['30001', 30_001],
    ['a day', 86_400_000],
    ['-1', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['undefined', undefined],
    ['null', null],
    ['a string', '0'],
  ] as [string, unknown][]) {
    it(`refuses with a silence of ${name}`, async () => {
      const s = setup({ privateSilentMs: () => ms as number });
      await expectRefused(s, GOOD, 'private-feed-stale');
      expect(s.marketCalls).toEqual([]);
      expect(s.bookCalls).toEqual([]);
    });
  }

  it('comes before the book: a stale private feed with an unwatched book is private-feed-stale', async () => {
    const s = setup({ privateSilentMs: () => 30_001, book: () => undefined });
    await expectRefused(s, GOOD, 'private-feed-stale');
  });
});

describe('check 8, the book', () => {
  it('asks for the book of the intent\'s ticker, at 8 and again at 11', async () => {
    const s = setup();
    expect((await s.gateway.place({ ...GOOD, ticker: 'KXOTHER-7' })).kind).toBe('placed');
    expect(s.bookCalls).toEqual(['KXOTHER-7', 'KXOTHER-7']);
  });

  it('refuses book-not-watched when the book is undefined, and does not read the market', async () => {
    const s = setup({ book: () => undefined });
    await expectRefused(s, GOOD, 'book-not-watched');
    expect(s.marketCalls).toEqual([]);
  });

  it('refuses book-not-live when the book read throws', async () => {
    const s = setup({
      book: () => {
        throw new Error('boom');
      },
    });
    await expectRefused(s, GOOD, 'book-not-live');
    expect(s.marketCalls).toEqual([]);
  });

  it('refuses book-not-live when the book is not an object (null, a string, a number)', async () => {
    for (const b of [null, 'book', 5, true]) {
      const s = setup({ book: () => b as never });
      await expectRefused(s, GOOD, 'book-not-live');
      expect(s.marketCalls).toEqual([]);
    }
  });

  it('refuses book-not-live when feedLive is not exactly true', async () => {
    for (const feedLive of [false, undefined, null, 1, 'true'] as unknown[]) {
      const s = setup({ book: () => bookOf({ feedLive: feedLive as boolean }) });
      await expectRefused(s, GOOD, 'book-not-live');
      expect(s.marketCalls).toEqual([]);
    }
  });

  it('refuses book-not-live when reliable is not exactly true', async () => {
    for (const reliable of [false, undefined, null, 1, 'true'] as unknown[]) {
      const s = setup({ book: () => bookOf({ reliable: reliable as boolean }) });
      await expectRefused(s, GOOD, 'book-not-live');
      expect(s.marketCalls).toEqual([]);
    }
  });

  it('is book-not-live, not stale, when the book is not live and its silence is also bad', async () => {
    const s = setup({ book: () => bookOf({ feedLive: false, silentMs: undefined }) });
    await expectRefused(s, GOOD, 'book-not-live');
    const t = setup({ book: () => bookOf({ reliable: false, silentMs: 99_999 }) });
    await expectRefused(t, GOOD, 'book-not-live');
  });

  for (const ms of [0, 1, 29_999, 30_000]) {
    it(`passes with a book silence of ${ms} ms`, async () => {
      const s = setup({ book: () => bookOf({ silentMs: ms }) });
      expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    });
  }

  for (const [name, ms] of [
    ['30001', 30_001],
    ['-1', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['undefined', undefined],
    ['null', null],
    ['a string', '0'],
  ] as [string, unknown][]) {
    it(`refuses book-stale with a book silence of ${name}`, async () => {
      const s = setup({ book: () => bookOf({ silentMs: ms as number }) });
      await expectRefused(s, GOOD, 'book-stale');
      expect(s.marketCalls).toEqual([]);
    });
  }

  it('does not look at the book when the private feed refuses first', async () => {
    const s = setup({ privateLive: () => false });
    await expectRefused(s, GOOD, 'private-feed-down');
    expect(s.bookCalls).toEqual([]);
  });
});

describe('check 8, its place in the order of the checks', () => {
  it('comes after the clock: an unknown clock is clock-unknown even with the book unwatched and the private feed down', async () => {
    const s = setup({ clock: { offsetMs: () => undefined, kalshiNow: () => NOW }, book: () => undefined, privateLive: () => false });
    await expectRefused(s, GOOD, 'clock-unknown');
    expect(s.bookCalls).toEqual([]);
  });

  it('comes after the clock: a clock off by more than 5 s is clock-off', async () => {
    const s = setup({ clock: { offsetMs: () => 5_001, kalshiNow: () => NOW }, book: () => undefined, privateLive: () => false });
    await expectRefused(s, GOOD, 'clock-off');
    expect(s.bookCalls).toEqual([]);
  });

  it('comes after a press of the kill switch under way, the group and the pauses', async () => {
    const stopping = setup({ privateLive: () => false });
    stopping.state.stopping = true;
    await expectRefused(stopping, GOOD, 'stopping');
    const noGroup = setup({ privateLive: () => false });
    noGroup.state.groupId = undefined;
    await expectRefused(noGroup, GOOD, 'no-order-group');
    const paused = setup({ privateLive: () => false, exchangeStatus: () => Promise.resolve({ exchangeActive: true, tradingActive: false, shards: [] }) });
    await expectRefused(paused, GOOD, 'trading-paused');
  });

  it('comes before the market read: the book is read first, then the market, then the book again', async () => {
    const s = setup();
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.events).toEqual(['book', 'market', 'book']);
  });

  it('comes before the market read: a market that would not read still gives the book\'s refusal', async () => {
    const s = setup({ book: () => undefined, market: () => Promise.reject(new Error('down')) });
    await expectRefused(s, GOOD, 'book-not-watched');
  });

  it('is judged before the market is checked: an inactive market with a stale book is book-stale', async () => {
    const s = setup({ book: () => bookOf({ silentMs: 30_001 }), market: (t) => Promise.resolve(marketOf(t, { status: 'closed' })) });
    await expectRefused(s, GOOD, 'book-stale');
  });
});

describe('check 11: a resting order faces no band (fluffyfiesta\'s decision 15, cut 3; fluffyfiesta\'s decision 28 point 3)', () => {
  it('places a resting post-only order 30 cents off the midpoint, whether or not the caps are lifted', async () => {
    // book 10 to 90 cents, the midpoint 50: each order improves the best price on its own side, 30 cents from the midpoint, and doesn't cross
    const wide = { book: () => bookOf({ bestBid: 1000, bestAsk: 9000 }) };
    for (const lift of [{}, { capsLifted: () => true }]) {
      for (const [extra, yesPrice] of [
        [{ price: 8000 }, 8000],
        [{ action: 'sell', price: 2000 }, 2000],
        // a NO buy is an ask on the YES book: NO 20 cents is YES 80 cents
        [{ side: 'no', price: 2000 }, 8000],
      ] as const) {
        const s = setup({ ...wide, ...lift });
        expect((await s.gateway.place({ ...GOOD, ...extra })).kind).toBe('placed');
        expect(s.logs).toEqual(['gateway: an order was placed']);
        expect(s.commits[0]?.yesPrice).toBe(yesPrice);
        expect(s.created).toHaveLength(1);
        expect(s.created[0]).toMatchObject({ postOnly: true });
      }
    }
  });

  it('places a resting order whose own side of the book is empty, with no last trade (null, none, 0)', async () => {
    for (const lastPrice of [null, undefined, 0]) {
      for (const [book, intent] of [
        [bookOf({ bestBid: null, bestAsk: 6000 }), GOOD], // a buy with no bids
        [bookOf({ bestBid: 4000, bestAsk: null }), { ...GOOD, action: 'sell' }], // a sell with no asks
        [bookOf({ bestBid: null, bestAsk: null }), GOOD], // neither side
      ] as const) {
        const s = setup({ book: () => book });
        s.state.lastPrice = lastPrice;
        expect((await s.gateway.place(intent)).kind).toBe('placed');
        expect(s.commits[0]?.yesPrice).toBe(5000);
      }
    }
  });

  it('places a resting buy and a resting sell on a book with either side empty: an empty side is readable', async () => {
    for (const book of [bookOf({ bestBid: null }), bookOf({ bestAsk: null }), bookOf({ bestBid: null, bestAsk: null })]) {
      for (const intent of [GOOD, { ...GOOD, action: 'sell' }]) {
        const s = setup({ book: () => book });
        expect((await s.gateway.place(intent)).kind).toBe('placed');
        expect(s.commits[0]?.yesPrice).toBe(5000);
        expect(s.created).toHaveLength(1);
      }
    }
  });

  it('still fails closed on a book that cannot be read: a $0 bid, a $1 ask, a side that is not a number, a crossed or a locked book refuse book-not-live', async () => {
    // Each pair is a resting buy and a resting sell that would not cross the book read, so only the book rule at 11 refuses them.
    for (const [book, buy, sell] of [
      [bookOf({ bestBid: 0 }), 5000, 7000],
      [bookOf({ bestAsk: 10_000 }), 5000, 3000],
      [bookOf({ bestBid: '4000' as unknown as number }), 5000, 7000],
      [bookOf({ bestBid: 6000, bestAsk: 4000 }), 3000, 7000], // crossed
      [bookOf({ bestBid: 5500, bestAsk: 5500 }), 5000, 6000], // locked
    ] as const) {
      for (const intent of [
        { ...GOOD, price: buy },
        { ...GOOD, action: 'sell', price: sell },
      ]) {
        for (const lift of [{}, { capsLifted: () => true }]) {
          const s = setup({ book: () => book, ...lift });
          await expectRefused(s, intent, 'book-not-live');
        }
      }
    }
  });

  it('refuses book-not-live when a book that was readable at 8 is crossed by 11', async () => {
    const seq = bookThen(() => bookOf(), () => bookOf({ bestBid: 6000, bestAsk: 4000 }));
    const s = setup({ book: seq.book });
    await expectRefused(s, { ...GOOD, price: 3000 }, 'book-not-live');
    expect(seq.calls).toEqual(['KXTEST-1', 'KXTEST-1']);
  });

  it('still refuses a resting order that would cross the book would-cross (check 13, unchanged), judged on the book read at 11', async () => {
    // book 40 to 60: a bid at or over the best ask crosses it, and an ask at or under the best bid
    for (const intent of [
      { ...GOOD, price: 6000 },
      { ...GOOD, price: 9000 },
      { ...GOOD, action: 'sell', price: 4000 },
      { ...GOOD, side: 'no', price: 6000 }, // YES 4000: an ask at the best bid
    ]) {
      await expectRefused(setup(), intent, 'would-cross');
    }
    // a book that moved by 11 so that the buy at 50 cents reaches the best ask
    const seq = bookThen(() => bookOf(), () => bookOf({ bestBid: 3000, bestAsk: 5000 }));
    await expectRefused(setup({ book: seq.book }), GOOD, 'would-cross');
    expect(seq.calls).toEqual(['KXTEST-1', 'KXTEST-1']);
  });
});

describe('check 11, its place among the later checks: a resting order on a crossed book', () => {
  const CROSSED = (): GatewayBook => bookOf({ bestBid: 6000, bestAsk: 4000 });

  /** Clears what the first order left, so `expectRefused` judges the second alone. */
  const forget = (s: ReturnType<typeof setup>): void => {
    s.logs.length = 0;
    s.created.length = 0;
    s.recorded.length = 0;
    s.commits.length = 0;
  };

  it('comes before the identical-order rule (12): an identical repeat on a book crossed by the read at 11 is book-not-live, not identical', async () => {
    // reads 1 and 2 are the first order's (8 and 11), read 3 the repeat's at 8, read 4 the repeat's at 11
    let reads = 0;
    const s = setup({ book: () => (++reads <= 3 ? bookOf() : CROSSED()) });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    s.state.now = NOW + 1000; // the same market, side, price and count, 1 s later: within the 5 s
    forget(s);
    await expectRefused(s, GOOD, 'book-not-live');
    expect(reads).toBe(4);

    // the same repeat on a book that is not crossed at 11 is identical: it does reach 12
    const t = setup();
    expect((await t.gateway.place(GOOD)).kind).toBe('placed');
    t.state.now = NOW + 1000;
    forget(t);
    await expectRefused(t, GOOD, 'identical');
  });

  it('comes after the daily cap (10): an order over the daily cap on a book crossed by 11 is daily-cap, and 11\'s read is never made', async () => {
    const seq = bookThen(() => bookOf(), CROSSED);
    const s = setup({ book: seq.book, ledger: { dayCost: () => Promise.resolve(DAILY_CAP) } });
    await expectRefused(s, GOOD, 'daily-cap');
    expect(seq.calls).toEqual(['KXTEST-1']);

    // with the caps lifted (no daily cap) the same order on the same book reaches 11 and is book-not-live there
    const lifted = bookThen(() => bookOf(), CROSSED);
    const t = setup({ book: lifted.book, ledger: { dayCost: () => Promise.resolve(DAILY_CAP) }, capsLifted: () => true });
    await expectRefused(t, GOOD, 'book-not-live');
    expect(lifted.calls).toEqual(['KXTEST-1', 'KXTEST-1']);
  });
});

describe('check 11, the book read again', () => {
  it('reads the market between the two reads of the book, and the second read is its own call', async () => {
    const s = setup();
    await s.gateway.place(GOOD);
    expect(s.bookCalls).toHaveLength(2);
    expect(s.events).toEqual(['book', 'market', 'book']);
  });

  for (const [name, later, reason] of [
    ['not live', () => bookOf({ feedLive: false }), 'book-not-live'],
    ['not reliable', () => bookOf({ reliable: false }), 'book-not-live'],
    ['stale', () => bookOf({ silentMs: 30_001 }), 'book-stale'],
    ['silence unknown', () => bookOf({ silentMs: undefined }), 'book-stale'],
    ['unwatched', () => undefined, 'book-not-watched'],
    [
      'unreadable',
      (): never => {
        throw new Error('boom');
      },
      'book-not-live',
    ],
  ] as [string, () => GatewayBook | undefined, GatewayRefusal][]) {
    it(`refuses ${reason} when a book that was live at 8 is ${name} by 11, with nothing committed or sent`, async () => {
      const seq = bookThen(() => bookOf(), later);
      const s = setup({ book: seq.book });
      await expectRefused(s, GOOD, reason);
      expect(seq.calls).toEqual(['KXTEST-1', 'KXTEST-1']);
      expect(s.marketCalls).toEqual(['KXTEST-1']);
    });
  }

  it('passes a book that is still live, fresh at exactly 30000 ms by 11', async () => {
    const seq = bookThen(() => bookOf(), () => bookOf({ silentMs: 30_000 }));
    const s = setup({ book: seq.book });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });
});

describe('the private feed\'s guard again, right before the commit', () => {
  /** A `privateSilentMs` that gives each answer in turn (the last one for every call after). */
  function silences(...answers: unknown[]): { read: () => number | undefined; calls: () => number } {
    let n = 0;
    return {
      read: () => answers[Math.min(n++, answers.length - 1)] as number | undefined,
      calls: () => n,
    };
  }

  it('asks the private feed twice in a run that places: at 8 and right before the commit', async () => {
    const sil = silences(0, 0);
    const s = setup({ privateSilentMs: sil.read });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(sil.calls()).toBe(2);
  });

  it('refuses private-feed-stale when a silence that passed at 8 is over 30000 ms by the commit', async () => {
    const sil = silences(0, 30_001);
    const s = setup({ privateSilentMs: sil.read });
    await expectRefused(s, GOOD, 'private-feed-stale');
    expect(sil.calls()).toBe(2);
    expect(s.marketCalls).toEqual(['KXTEST-1']);
  });

  it('passes a silence of exactly 30000 ms at the commit', async () => {
    const sil = silences(0, 30_000);
    const s = setup({ privateSilentMs: sil.read });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
  });

  for (const [name, v] of [
    ['negative', -1],
    ['NaN', Number.NaN],
    ['undefined', undefined],
  ] as [string, unknown][]) {
    it(`refuses private-feed-stale when the silence is ${name} by the commit`, async () => {
      const sil = silences(0, v);
      const s = setup({ privateSilentMs: sil.read });
      await expectRefused(s, GOOD, 'private-feed-stale');
    });
  }

  it('refuses private-feed-down when the private feed went down between 8 and the commit', async () => {
    let calls = 0;
    const s = setup({ privateLive: () => ++calls === 1 });
    await expectRefused(s, GOOD, 'private-feed-down');
    expect(calls).toBe(2);
  });

  it('refuses private-feed-down when privateLive throws the second time', async () => {
    let calls = 0;
    const s = setup({
      privateLive: () => {
        if (++calls > 1) throw new Error('boom');
        return true;
      },
    });
    await expectRefused(s, GOOD, 'private-feed-down');
  });

  it('refuses private-feed-down when privateSilentMs throws the second time', async () => {
    let calls = 0;
    const s = setup({
      privateSilentMs: () => {
        if (++calls > 1) throw new Error('boom');
        return 0;
      },
    });
    await expectRefused(s, GOOD, 'private-feed-down');
  });

  it('comes after the identical-order rule: an identical repeat is refused without the second look', async () => {
    const sil = silences(0, 0, 0, 30_001);
    const s = setup({ privateSilentMs: sil.read });
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    s.state.now = NOW + 1000;
    s.logs.length = 0;
    // the repeat is identical (refused before the guard's second look)
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'identical' });
    expect(sil.calls()).toBe(3);
  });

  it('nothing is committed or sent when it refuses, and the next order places once the feed has heard again', async () => {
    const sil = silences(0, 30_001, 0, 0);
    const s = setup({ privateSilentMs: sil.read });
    expect((await s.gateway.place(GOOD)).kind).toBe('refused');
    expect(s.commits).toEqual([]);
    expect(s.created).toEqual([]);
    expect((await s.gateway.place(GOOD)).kind).toBe('placed');
    expect(s.commits).toHaveLength(1);
  });
});

describe('the refusals are logged as one fixed line', () => {
  it('logs `gateway: an order was refused (<reason>)` and nothing else, for each reason of 8 (the book\'s at 11 too)', async () => {
    const cases: [Overrides, GatewayRefusal][] = [
      [{ privateLive: () => false }, 'private-feed-down'],
      [{ privateSilentMs: () => 30_001 }, 'private-feed-stale'],
      [{ book: () => undefined }, 'book-not-watched'],
      [{ book: () => bookOf({ feedLive: false }) }, 'book-not-live'],
      [{ book: () => bookOf({ silentMs: 30_001 }) }, 'book-stale'],
    ];
    for (const [o, reason] of cases) {
      const s = setup(o);
      await expectRefused(s, GOOD, reason);
      expect(s.logs).toEqual([`gateway: an order was refused (${reason})`]);
    }
  });

  it('does not put the book, a price or a ticker in the line', async () => {
    // book 10 to 30 cents: the buy at 50 cents would cross it
    const s = setup({ book: () => bookOf({ bestBid: 1000, bestAsk: 3000 }) });
    expect(await s.gateway.place(GOOD)).toEqual({ kind: 'refused', reason: 'would-cross' });
    expect(s.logs).not.toEqual([]);
    for (const line of s.logs) {
      expect(line).not.toMatch(/1000|3000|5000|KXTEST/);
    }
  });
});
