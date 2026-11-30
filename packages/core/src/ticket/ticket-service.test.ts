/**
 * The ticket service (step ticket-i, KaDesk's decision 47): each call's mapping, the preview's figures (a YES buy, a YES sell, a NO buy, the day's cost
 * before and after and the cap, the fee, the payoff and a withheld one, not active, unpriced, no live book, would cross), the place handing the
 * gateway only the five fields (and `postOnly: false` only when told exactly `false`), the book watched and released, the close (one press, no press handed on), the put-back's counts, the state's subscription
 * (the first push, the refresh on a change and on the 5 s timer, never two reads at once, the filter, an unreadable position, unsubscribing and
 * `stop()`), and the lines. Every dependency is a fake, and the timers are scripted.
 */
import { describe, expect, it, vi } from 'vitest';
import type { TicketIntent, TicketState } from '@improvedbroccoli/protocol';
import type { KalshiOrder } from '../kalshi/orders';
import { CLOSE_READBACK_TRIES } from '../gateway/one-action-close';
import { DAILY_CAP, FEED_SILENCE_LIMIT_MS, LIFTED_PER_ORDER_CAP, PER_ORDER_CAP, type CancelResult, type GatewayBook, type PlaceResult } from '../gateway/gateway';
import type { OneActionCloseResult, PutBackResult } from '../gateway/one-action-close';
import { parseExactDecimal } from '../kalshi/decimal';
import type { Market, MarketPosition, Positions } from '../kalshi/types';
import type { MarketFee } from '../ledger/order-fee';
import type { CommittedOrder } from '../ledger/types';
import {
  createTicketService,
  TICKET_LATE_REFRESH_MS,
  TICKET_POLL_MS,
  TICKET_READ_DEADLINE_MS,
  TICKET_REFRESH_MS,
  type TicketServiceOptions,
} from './ticket-service';

const T = 'KXSECRET-MKT-A';
const T2 = 'KXSECRET-MKT-B';
const EV = 'KXSECRET-EV';
const NOW = 1_800_000_000_000;
const TODAY = '2026-11-20';
const KEY = '11111111-2222-4333-8444-555555555555';

const marketOf = (extra: Record<string, unknown> = {}): Market =>
  ({
    ticker: T,
    eventTicker: EV,
    status: 'active',
    exchangeIndex: 0,
    exchangeIndexGiven: true,
    marketType: 'binary',
    notionalValue: 10_000,
    strikeType: null,
    customStrike: null,
    functionalStrike: null,
    settlementBoundsType: 'default',
    priceRanges: [{ start: 0, end: 10_000, step: 100 }],
    ...extra,
  }) as unknown as Market;

const bookOf = (extra: Partial<GatewayBook> = {}): GatewayBook => ({ feedLive: true, silentMs: 0, reliable: true, bestBid: 4000, bestAsk: 6000, ...extra });

const feeOf = (): Promise<MarketFee | undefined> => Promise.resolve({ eventTicker: EV, largestSince: () => parseExactDecimal('0.07')! });

const orderOf = (over: Partial<CommittedOrder> = {}): CommittedOrder => ({
  orderKey: KEY,
  source: 'improvedbroccoli',
  subaccount: 0,
  ticker: T,
  eventTicker: EV,
  bookSide: 'bid',
  yesPrice: 4500,
  count: 100,
  immediateClose: false,
  maxCost: 450_000,
  maxFee: 11_000,
  localDate: TODAY,
  committedAtMs: NOW,
  state: 'accepted',
  stateAtMs: NOW,
  countedCost: 450_000,
  countedFee: 11_000,
  largestPaid: 4500,
  largestCount: 100,
  ...over,
});

const positionOf = (position: number, ticker = T): MarketPosition =>
  ({ ticker, exchangeIndex: 0, position, totalTraded: null, marketExposure: null, realizedPnl: null, feesPaid: null, lastUpdatedTs: null }) as MarketPosition;

interface Timer {
  fn: () => void;
  ms: number;
  live: boolean;
}

/** Scripted timers: nothing fires until a test says so. */
function fakeTimers() {
  const all: Timer[] = [];
  return {
    setTimer: (fn: () => void, ms: number): unknown => {
      const t: Timer = { fn, ms, live: true };
      all.push(t);
      return t;
    },
    clearTimer: (t: unknown): void => {
      (t as Timer).live = false;
    },
    /** Fires every live timer of this length that is pending now (timers they arm wait for the next call). */
    fire: (ms: number): void => {
      for (const t of all.filter((x) => x.live && x.ms === ms)) {
        t.live = false;
        t.fn();
      }
    },
    pending: (ms: number): number => all.filter((x) => x.live && x.ms === ms).length,
    live: (): number => all.filter((x) => x.live).length,
  };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

interface Setup {
  o: TicketServiceOptions;
  timers: ReturnType<typeof fakeTimers>;
  logs: string[];
  placed: unknown[];
  watched: string[];
  released: string[];
  closeCalls: { ticker: string; rest: unknown[] }[];
  listeners: Set<(t: string | undefined) => void>;
  changed: (t?: string) => void;
}

function setup(over: Partial<TicketServiceOptions> = {}): Setup {
  const timers = fakeTimers();
  const logs: string[] = [];
  const placed: unknown[] = [];
  const watched: string[] = [];
  const released: string[] = [];
  const closeCalls: { ticker: string; rest: unknown[] }[] = [];
  const listeners = new Set<(t: string | undefined) => void>();
  const o: TicketServiceOptions = {
    gateway: {
      place: (intent): Promise<PlaceResult> => {
        placed.push(intent);
        return Promise.resolve({ kind: 'placed', orderKey: KEY, orderId: 'oid-secret' });
      },
      cancel: (): Promise<CancelResult> => Promise.resolve({ kind: 'canceled' }),
    },
    oneClose: {
      close: (ticker: string, ...rest: unknown[]): Promise<OneActionCloseResult> => {
        closeCalls.push({ ticker, rest });
        return Promise.resolve({ kind: 'flat', fractionLeft: false });
      },
      putBack: (): Promise<PutBackResult> => Promise.resolve({ kind: 'none' }),
      offered: () => 0,
    },
    market: () => Promise.resolve(marketOf()),
    feeOf,
    ledger: { dayCost: () => Promise.resolve(2_000_000), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve([]) },
    positions: () => Promise.resolve({ markets: [], events: [] }),
    account: () => 0,
    book: () => bookOf(),
    watchBook: (ticker) => {
      watched.push(ticker);
      return () => {
        released.push(ticker);
      };
    },
    onOrdersChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    log: (line) => {
      logs.push(line);
    },
    now: () => NOW,
    localDate: () => TODAY,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...over,
  };
  return { o, timers, logs, placed, watched, released, closeCalls, listeners, changed: (t) => [...listeners].forEach((l) => l(t)) };
}

const BUY_YES: TicketIntent = { ticker: T, side: 'yes', action: 'buy', price: 5000, count: 100 };

describe('preview', () => {
  it('works out a YES buy: the cost, the fee, the day before and after, the cap, the payoff', async () => {
    const s = setup();
    const p = await createTicketService(s.o).preview(BUY_YES);
    // Cost 0.50; fee: ceil(0.07 * 7 * 100 * 5000 * 5000 / 10^6) = 1225, plus 100 for a fill and a cent (10,000) for the rounding.
    expect(p).toEqual({
      kind: 'ok',
      maxCost: 500_000,
      maxFee: 11_325,
      dayCostBefore: 2_000_000,
      dayCostAfter: 2_000_000 + 500_000 + 11_325,
      dayCap: DAILY_CAP,
      overCap: false,
      wouldCross: false,
      payoff: { kind: 'value', payout: 1_000_000, profitIfRight: 1_000_000 - 500_000 - 11_325, maxLoss: 511_325 },
    });
  });

  it('works out a YES sell (an ask on the YES book, paid at $1 less the price)', async () => {
    const s = setup();
    const p = await createTicketService(s.o).preview({ ticker: T, side: 'yes', action: 'sell', price: 6000, count: 100 });
    expect(p).toMatchObject({ kind: 'ok', maxCost: 400_000, wouldCross: false, payoff: { kind: 'value', payout: 1_000_000 } });
  });

  it('flags an order that would take the day over its cap: strictly over, not at the cap', async () => {
    const withDay = (day: number) =>
      createTicketService(setup({ ledger: { dayCost: () => Promise.resolve(day), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve([]) } }).o).preview(BUY_YES);
    // The order's cost and fee are 511,325.
    expect(await withDay(DAILY_CAP - 511_325)).toMatchObject({ kind: 'ok', dayCostAfter: DAILY_CAP, overCap: false });
    expect(await withDay(DAILY_CAP - 511_324)).toMatchObject({ kind: 'ok', dayCostAfter: DAILY_CAP + 1, overCap: true });
    expect(await withDay(DAILY_CAP)).toMatchObject({ kind: 'ok', overCap: true });
  });

  describe('while the caps are lifted (KaDesk\'s decision 59)', () => {
    const UNTIL = NOW + 3_600_000;
    const lifted = (until: () => number | null, over: Partial<TicketServiceOptions> = {}) => createTicketService(setup({ capsLiftedUntil: until, ...over }).o);
    const overDay = { dayCost: () => Promise.resolve(DAILY_CAP), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve([]) };

    it('carries the end of the lift and reports no cap breach, however far over the day goes', async () => {
      const p = await lifted(() => UNTIL, { ledger: overDay }).preview(BUY_YES);
      expect(p).toMatchObject({ kind: 'ok', overCap: false, capsLiftedUntil: UNTIL, dayCap: DAILY_CAP, dayCostBefore: DAILY_CAP });
      if (p.kind === 'ok') expect(p.dayCostAfter).toBeGreaterThan(DAILY_CAP);
    });

    it('lifts the per-order cap to 100 contracts: a count over the ordinary cap is a preview with its figures', async () => {
      const p = await lifted(() => UNTIL).preview({ ...BUY_YES, count: PER_ORDER_CAP * 5 });
      expect(p).toMatchObject({ kind: 'ok', maxCost: 2_500_000, capsLiftedUntil: UNTIL, overCap: false });
    });

    it('previews 100 contracts, and refuses the smallest step over (100.01) as over-per-order-cap (KaDesk\'s decision 61)', async () => {
      expect(LIFTED_PER_ORDER_CAP).toBe(10_000);
      const svc = lifted(() => UNTIL);
      expect(await svc.preview({ ...BUY_YES, count: LIFTED_PER_ORDER_CAP })).toMatchObject({ kind: 'ok', capsLiftedUntil: UNTIL });
      expect(await svc.preview({ ...BUY_YES, count: LIFTED_PER_ORDER_CAP + 1 })).toEqual({ kind: 'unavailable', reason: 'over-per-order-cap' });
    });

    it('keeps the other checks: the grid, the book and the cross', async () => {
      const svc = lifted(() => UNTIL);
      expect(await svc.preview({ ...BUY_YES, price: 5050, count: PER_ORDER_CAP * 5 })).toEqual({ kind: 'unavailable', reason: 'off-grid' });
      expect(await lifted(() => UNTIL, { book: () => bookOf({ feedLive: false }) }).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'no-live-book' });
      expect(await svc.preview({ ...BUY_YES, price: 7000 })).toMatchObject({ kind: 'ok', wouldCross: true, capsLiftedUntil: UNTIL });
    });

    it('carries nothing when the caps hold: not given, null, or a lift that is over', async () => {
      const holds = [undefined, () => null, () => NOW, () => NOW - 1];
      for (const until of holds) {
        const svc = createTicketService(setup(until === undefined ? { ledger: overDay } : { capsLiftedUntil: until, ledger: overDay }).o);
        const p = await svc.preview(BUY_YES);
        expect(p).toMatchObject({ kind: 'ok', overCap: true });
        expect(p).not.toHaveProperty('capsLiftedUntil');
        expect(await svc.preview({ ...BUY_YES, count: PER_ORDER_CAP + 1 })).toEqual({ kind: 'unavailable', reason: 'over-per-order-cap' });
      }
    });

    it('treats a throw or a value that is not a whole number as the caps holding', async () => {
      const odd: (() => unknown)[] = [
        () => {
          throw new Error('no answer');
        },
        () => true,
        () => 'soon',
        () => NaN,
        () => Infinity,
        () => UNTIL + 0.5,
        () => ({ liftedUntil: UNTIL }),
      ];
      for (const until of odd) {
        const svc = lifted(until as () => number | null);
        expect(await svc.preview({ ...BUY_YES, count: PER_ORDER_CAP + 1 })).toEqual({ kind: 'unavailable', reason: 'over-per-order-cap' });
        expect(await svc.preview(BUY_YES)).not.toHaveProperty('capsLiftedUntil');
      }
    });

    it('asks again at each preview, so a lift that ends takes the cap back', async () => {
      let until: number | null = UNTIL;
      const svc = lifted(() => until);
      expect(await svc.preview({ ...BUY_YES, count: PER_ORDER_CAP + 1 })).toMatchObject({ kind: 'ok', capsLiftedUntil: UNTIL });
      until = null;
      expect(await svc.preview({ ...BUY_YES, count: PER_ORDER_CAP + 1 })).toEqual({ kind: 'unavailable', reason: 'over-per-order-cap' });
    });

    it('does not change what place hands the gateway', async () => {
      const s = setup({ capsLiftedUntil: () => UNTIL });
      await createTicketService(s.o).place({ ...BUY_YES, count: 500 });
      expect(s.placed).toEqual([{ ticker: T, side: 'yes', action: 'buy', price: 5000, count: 500 }]);
    });
  });

  it('is unavailable for a count over the per-order cap, and for a price off the market grid', async () => {
    const svc = createTicketService(setup().o);
    expect(await svc.preview({ ...BUY_YES, count: PER_ORDER_CAP })).toMatchObject({ kind: 'ok' });
    expect(await svc.preview({ ...BUY_YES, count: PER_ORDER_CAP + 1 })).toEqual({ kind: 'unavailable', reason: 'over-per-order-cap' });
    // The market's grid steps by 100: 5050 is off it (a NO price is judged as its YES complement).
    expect(await svc.preview({ ...BUY_YES, price: 5050 })).toEqual({ kind: 'unavailable', reason: 'off-grid' });
    expect(await svc.preview({ ticker: T, side: 'no', action: 'buy', price: 3050, count: 100 })).toEqual({ kind: 'unavailable', reason: 'off-grid' });
    // Unknown bands refuse, as the gateway's check does.
    const none = createTicketService(setup({ market: () => Promise.resolve(marketOf({ priceRanges: [] })) }).o);
    expect(await none.preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'off-grid' });
    const missing = createTicketService(setup({ market: () => Promise.resolve(marketOf({ priceRanges: undefined })) }).o);
    expect(await missing.preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'off-grid' });
  });

  it('is unavailable when the market read is not the market asked for', async () => {
    const s = setup({ market: () => Promise.resolve(marketOf({ ticker: T2 })) });
    expect(await createTicketService(s.o).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'market-unreadable' });
  });

  it('works out a NO buy (the opposite order on the YES book at the complement price)', async () => {
    const s = setup();
    // Buying NO at 30 cents is an ask on YES at 70 cents: it pays 30 cents a contract, and crosses nothing at a 40 to 60 book.
    const p = await createTicketService(s.o).preview({ ticker: T, side: 'no', action: 'buy', price: 3000, count: 100 });
    expect(p).toMatchObject({ kind: 'ok', maxCost: 300_000, maxFee: 11_129, wouldCross: false, payoff: { kind: 'value', payout: 1_000_000, maxLoss: 311_129 } });
  });

  it('says a bid at the ask would cross, and an ask at the bid', async () => {
    const s = setup();
    const svc = createTicketService(s.o);
    expect(await svc.preview({ ...BUY_YES, price: 6000 })).toMatchObject({ kind: 'ok', wouldCross: true });
    expect(await svc.preview({ ...BUY_YES, price: 5900 })).toMatchObject({ kind: 'ok', wouldCross: false });
    expect(await svc.preview({ ticker: T, side: 'yes', action: 'sell', price: 4000, count: 100 })).toMatchObject({ kind: 'ok', wouldCross: true });
    // A NO buy at 40 cents is an ask on YES at 60: it does not reach a bid of 40; at 60 cents it is a YES ask at 40, which crosses.
    expect(await svc.preview({ ticker: T, side: 'no', action: 'buy', price: 6000, count: 100 })).toMatchObject({ kind: 'ok', wouldCross: true });
  });

  it('counts the day against the latest date any order counted against when that is later', async () => {
    const dates: string[] = [];
    const s = setup({
      ledger: {
        dayCost: (d) => {
          dates.push(d);
          return Promise.resolve(7);
        },
        latestLocalDate: () => Promise.resolve('2026-11-25'),
        openOrders: () => Promise.resolve([]),
      },
    });
    expect(await createTicketService(s.o).preview(BUY_YES)).toMatchObject({ kind: 'ok', dayCostBefore: 7 });
    expect(dates).toEqual(['2026-11-25']);
    const s2 = setup({
      ledger: {
        dayCost: (d) => {
          dates.push(d);
          return Promise.resolve(7);
        },
        latestLocalDate: () => Promise.resolve('2026-11-01'),
        openOrders: () => Promise.resolve([]),
      },
    });
    await createTicketService(s2.o).preview(BUY_YES);
    expect(dates[1]).toBe(TODAY);
  });

  it('shows the trading account\'s day: with account 3 the day is read for account 3, not the primary account', async () => {
    const asked: number[] = [];
    const days: Record<number, number> = { 0: 11_000_000, 3: 5 };
    const s = setup({
      account: () => 3,
      ledger: {
        dayCost: (_d, subaccount) => {
          asked.push(subaccount);
          return Promise.resolve(days[subaccount] ?? -1);
        },
        latestLocalDate: () => Promise.resolve(undefined),
        openOrders: () => Promise.resolve([]),
      },
    });
    expect(await createTicketService(s.o).preview(BUY_YES)).toMatchObject({ kind: 'ok', dayCostBefore: 5, overCap: false });
    expect(asked).toEqual([3]);
  });

  it('has no day\'s cost to show with no account (undefined, a throw, or not an integer 0 to 63): unavailable no-subaccount, the ledger not asked', async () => {
    for (const account of [() => undefined, () => { throw new Error('x'); }, () => 64, () => 1.5, () => -1] as (() => number | undefined)[]) {
      let asked = 0;
      const s = setup({
        account,
        ledger: {
          dayCost: () => {
            asked++;
            return Promise.resolve(0);
          },
          latestLocalDate: () => Promise.resolve(undefined),
          openOrders: () => Promise.resolve([]),
        },
      });
      expect(await createTicketService(s.o).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'no-subaccount' });
      expect(asked).toBe(0);
    }
  });

  it('withholds the payoff for a market that fails the $1-payout test, with a fixed reason', async () => {
    const s = setup({ market: () => Promise.resolve(marketOf({ notionalValue: 5000 })) });
    expect(await createTicketService(s.o).preview(BUY_YES)).toMatchObject({ kind: 'ok', payoff: { kind: 'withheld', reason: 'not-one-dollar' } });
    const s2 = setup({ market: () => Promise.resolve(marketOf({ notionalValue: null })) });
    expect(await createTicketService(s2.o).preview(BUY_YES)).toMatchObject({ kind: 'ok', payoff: { kind: 'withheld', reason: 'payout-unknown' } });
  });

  it('gives a resting order no band and no slippage limit, wherever its price is, with the caps lifted or not (fluffyfiesta\'s decision 15 cut 3, fluffyfiesta\'s decision 28 point 3)', async () => {
    const wide = { book: () => bookOf({ bestBid: 2000, bestAsk: 8000 }) };
    const services = [
      createTicketService(setup(wide).o),
      createTicketService(setup({ ...wide, capsLiftedUntil: () => NOW + 3_600_000 }).o),
      // a side empty and no last trade: once "no centre"
      createTicketService(setup({ book: () => bookOf({ bestBid: null, bestAsk: 8000 }), market: () => Promise.resolve(marketOf({ lastPrice: undefined })) }).o),
    ];
    // At the middle, improving on the best bid far from the middle, crossing the ask, behind the best bid, and a NO buy that crosses the bid.
    const intents: TicketIntent[] = [5000, 7500, 9000, 1000].map((price) => ({ ...BUY_YES, price }));
    intents.push({ ticker: T, side: 'no', action: 'buy', price: 9000, count: 100 });
    for (const svc of services) {
      for (const intent of intents) {
        const p = await svc.preview(intent);
        expect(p).toMatchObject({ kind: 'ok' });
        expect(p).not.toHaveProperty('band');
        expect(p).not.toHaveProperty('slippage');
      }
    }
  });

  it('is unavailable for a market that is not active, one that cannot be read, and one that times out', async () => {
    const svc = (market: TicketServiceOptions['market']) => createTicketService(setup({ market }).o);
    expect(await svc(() => Promise.resolve(marketOf({ status: 'closed' }))).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'market-not-active' });
    expect(await svc(() => Promise.reject(new Error('secret-detail'))).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'market-unreadable' });
    const s = setup({ market: () => new Promise<Market>(() => undefined) });
    const pending = createTicketService(s.o).preview(BUY_YES);
    await flush();
    s.timers.fire(TICKET_READ_DEADLINE_MS);
    expect(await pending).toEqual({ kind: 'unavailable', reason: 'market-unreadable' });
  });

  it('previews a market of any exchange index, given or not: the order group for it is the gateway’s decision (Kenning\'s decision 39)', async () => {
    const svc = (extra: Record<string, unknown>) => createTicketService(setup({ market: () => Promise.resolve(marketOf(extra)) }).o);
    for (const extra of [{ exchangeIndex: 0, exchangeIndexGiven: true }, { exchangeIndex: 3, exchangeIndexGiven: true }, { exchangeIndex: 2 }, { exchangeIndex: 0, exchangeIndexGiven: false }]) {
      expect(await svc(extra).preview(BUY_YES)).toMatchObject({ kind: 'ok' });
    }
  });

  it('is unavailable when the fee cannot be priced', async () => {
    for (const f of [
      () => Promise.resolve(undefined),
      () => Promise.reject(new Error('x')),
      () => Promise.resolve({ eventTicker: EV, largestSince: () => undefined }),
    ]) {
      const s = setup({ feeOf: f });
      expect(await createTicketService(s.o).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'unpriced' });
    }
  });

  it('is unavailable for an order that is not an order, without throwing', async () => {
    const svc = createTicketService(setup().o);
    expect(await svc.preview({ ...BUY_YES, price: 0 })).toEqual({ kind: 'unavailable', reason: 'bad-order' });
    expect(await svc.preview({ ...BUY_YES, count: 0 })).toEqual({ kind: 'unavailable', reason: 'bad-order' });
    expect(await svc.preview({ ...BUY_YES, side: 'maybe' as never })).toEqual({ kind: 'unavailable', reason: 'bad-order' });
  });

  it('is unavailable when the day cannot be read', async () => {
    const a = setup({ ledger: { dayCost: () => Promise.reject(new Error('x')), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve([]) } });
    expect(await createTicketService(a.o).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'day-unreadable' });
    const b = setup({ ledger: { dayCost: () => Promise.resolve(-1), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve([]) } });
    expect(await createTicketService(b.o).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'day-unreadable' });
  });

  it('is unavailable without a live, reliable book: the summary cannot say whether it would cross', async () => {
    for (const book of [undefined, bookOf({ feedLive: false }), bookOf({ reliable: false })]) {
      const s = setup({ book: () => book });
      expect(await createTicketService(s.o).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'no-live-book' });
    }
    const s = setup({
      book: () => {
        throw new Error('x');
      },
    });
    expect(await createTicketService(s.o).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'no-live-book' });
  });

  it('is unavailable for a book not heard from within 30 s, or with a silence that is not a number from 0 to 30 s', async () => {
    for (const silentMs of [FEED_SILENCE_LIMIT_MS + 1, undefined, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const s = setup({ book: () => bookOf({ silentMs }) });
      expect(await createTicketService(s.o).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'no-live-book' });
    }
    // The limit itself is still heard lately, as the gateway counts it.
    for (const silentMs of [0, FEED_SILENCE_LIMIT_MS]) {
      const s = setup({ book: () => bookOf({ silentMs }) });
      expect(await createTicketService(s.o).preview(BUY_YES)).toMatchObject({ kind: 'ok' });
    }
  });

  it('watches the market book for its length and releases it however it ends', async () => {
    const s = setup();
    const svc = createTicketService(s.o);
    await svc.preview(BUY_YES);
    expect(s.watched).toEqual([T]);
    expect(s.released).toEqual([T]);
    const bad = setup({ market: () => Promise.reject(new Error('x')) });
    await createTicketService(bad.o).preview(BUY_YES);
    expect(bad.released).toEqual([T]);
    const thrown = setup({
      feeOf: () => {
        throw new Error('x');
      },
    });
    await createTicketService(thrown.o).preview(BUY_YES);
    expect(thrown.released).toEqual([T]);
    // The release comes after the reads, not before them.
    const order: string[] = [];
    const late = setup({
      market: () => {
        order.push('market');
        return Promise.resolve(marketOf());
      },
      watchBook: () => {
        order.push('watch');
        return () => order.push('release');
      },
    });
    await createTicketService(late.o).preview(BUY_YES);
    expect(order).toEqual(['watch', 'market', 'release']);
  });

  it('is unavailable when the book cannot be watched, and after stop', async () => {
    const s = setup({
      watchBook: () => {
        throw new Error('x');
      },
    });
    expect(await createTicketService(s.o).preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'no-live-book' });
    const t = setup();
    const svc = createTicketService(t.o);
    svc.stop();
    expect(await svc.preview(BUY_YES)).toEqual({ kind: 'unavailable', reason: 'stopped' });
    expect(t.watched).toEqual([]);
  });
});

describe('place', () => {
  it('hands the gateway exactly the five fields, whatever the caller put on the intent', async () => {
    const s = setup();
    const evil = { ...BUY_YES, close: true, extraPress: true, noConfirmation: true, closingOnly: true, confirm: true, extra: 'x' } as unknown as TicketIntent;
    expect(await createTicketService(s.o).place(evil)).toEqual({ kind: 'placed' });
    expect(s.placed).toEqual([{ ticker: T, side: 'yes', action: 'buy', price: 5000, count: 100 }]);
    expect(Object.keys(s.placed[0] as object).sort()).toEqual(['action', 'count', 'price', 'side', 'ticker']);
  });

  it('drops post-only only when told exactly false (fluffyfiesta\'s decision 15, cut 4): the gateway is handed postOnly: false, and nothing else of the toggle', async () => {
    const s = setup();
    expect(await createTicketService(s.o).place(BUY_YES, false)).toEqual({ kind: 'placed' });
    expect(s.placed).toStrictEqual([{ ticker: T, side: 'yes', action: 'buy', price: 5000, count: 100, postOnly: false }]);
    // a postOnly on the intent itself is a sixth field, never handed on: the toggle is the place's own argument
    const t = setup();
    await createTicketService(t.o).place({ ...BUY_YES, postOnly: false } as unknown as TicketIntent);
    expect(t.placed).toStrictEqual([{ ticker: T, side: 'yes', action: 'buy', price: 5000, count: 100 }]);
  });

  it('absent, true or an odd value hands the gateway no postOnly key, which means post-only (fail closed)', async () => {
    const odd = [undefined, true, 'false', 0, null, {}] as unknown as (boolean | undefined)[];
    for (const postOnly of odd) {
      const s = setup();
      expect(await createTicketService(s.o).place(BUY_YES, postOnly)).toEqual({ kind: 'placed' });
      expect(s.placed).toStrictEqual([{ ticker: T, side: 'yes', action: 'buy', price: 5000, count: 100 }]);
      expect('postOnly' in (s.placed[0] as object)).toBe(false);
    }
    const s = setup();
    await createTicketService(s.o).place(BUY_YES);
    expect(s.placed).toStrictEqual([{ ticker: T, side: 'yes', action: 'buy', price: 5000, count: 100 }]);
    expect('postOnly' in (s.placed[0] as object)).toBe(false);
  });

  it('maps the gateway answers: placed, refused with its reason, not placed with its code, unknown', async () => {
    const answer = async (r: PlaceResult) => createTicketService(setup({ gateway: { place: () => Promise.resolve(r), cancel: () => Promise.resolve({ kind: 'canceled' }) } }).o).place(BUY_YES);
    expect(await answer({ kind: 'placed', orderKey: KEY, orderId: 'oid-secret' })).toEqual({ kind: 'placed' });
    expect(await answer({ kind: 'refused', reason: 'daily-cap' })).toEqual({ kind: 'refused', reason: 'daily-cap' });
    expect(await answer({ kind: 'refused', reason: 'would-cross' })).toEqual({ kind: 'refused', reason: 'would-cross' });
    expect(await answer({ kind: 'refused', reason: 'no-subaccount' })).toEqual({ kind: 'refused', reason: 'no-subaccount' });
    expect(await answer({ kind: 'not-placed', orderKey: KEY, code: 'post_only_cross' })).toEqual({ kind: 'not-placed', code: 'post_only_cross' });
    expect(await answer({ kind: 'unknown', orderKey: KEY })).toEqual({ kind: 'unknown' });
  });

  it('keeps an unknown outcome unknown and carries Kalshi’s code when it is a plain lowercase word (Kenning\'s decision 40)', async () => {
    const answer = async (r: PlaceResult) => createTicketService(setup({ gateway: { place: () => Promise.resolve(r), cancel: () => Promise.resolve({ kind: 'canceled' }) } }).o).place(BUY_YES);
    expect(await answer({ kind: 'unknown', orderKey: KEY, code: 'insufficient_shard_balance' })).toEqual({ kind: 'unknown', code: 'insufficient_shard_balance' });
    // Anything that is not a plain lowercase word rides no further: a ticker, an ID, a price, a key.
    for (const code of ['KXHIGHNY-26NOV21-B62.5', 'order 12345678', '2500', '', 'ABC', 'a'.repeat(60)]) {
      expect(await answer({ kind: 'unknown', orderKey: KEY, code }), code).toEqual({ kind: 'unknown' });
    }
  });

  it('says unknown when the gateway throws or rejects', async () => {
    const s = setup({
      gateway: {
        place: () => {
          throw new Error('secret-detail');
        },
        cancel: () => Promise.resolve({ kind: 'canceled' }),
      },
    });
    expect(await createTicketService(s.o).place(BUY_YES)).toEqual({ kind: 'unknown' });
    const r = setup({ gateway: { place: () => Promise.reject(new Error('x')), cancel: () => Promise.resolve({ kind: 'canceled' }) } });
    expect(await createTicketService(r.o).place(BUY_YES)).toEqual({ kind: 'unknown' });
    expect(r.released).toEqual([T]);
  });

  it('watches the book for the place and releases it after the gateway answers', async () => {
    const order: string[] = [];
    const s = setup({
      gateway: {
        place: () => {
          order.push('place');
          return Promise.resolve({ kind: 'placed', orderKey: KEY, orderId: 'o' });
        },
        cancel: () => Promise.resolve({ kind: 'canceled' }),
      },
      watchBook: () => {
        order.push('watch');
        return () => order.push('release');
      },
    });
    await createTicketService(s.o).place(BUY_YES);
    expect(order).toEqual(['watch', 'place', 'release']);
  });

  it('is refused when the book cannot be watched, and after stop, and the gateway is not asked', async () => {
    const s = setup({
      watchBook: () => {
        throw new Error('x');
      },
    });
    expect(await createTicketService(s.o).place(BUY_YES)).toEqual({ kind: 'refused', reason: 'book-not-watched' });
    expect(s.placed).toEqual([]);
    const t = setup();
    const svc = createTicketService(t.o);
    svc.stop();
    expect(await svc.place(BUY_YES)).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(t.placed).toEqual([]);
  });
});

describe('cancel', () => {
  const cancelWith = (r: CancelResult | Error) =>
    createTicketService(
      setup({
        gateway: {
          place: () => Promise.resolve({ kind: 'refused', reason: 'stopped' }),
          cancel: () => (r instanceof Error ? Promise.reject(r) : Promise.resolve(r)),
        },
      }).o,
    ).cancel(KEY);

  it('maps the gateway answers', async () => {
    expect(await cancelWith({ kind: 'canceled' })).toEqual({ kind: 'canceled' });
    expect(await cancelWith({ kind: 'not-confirmed' })).toEqual({ kind: 'not-confirmed' });
    expect(await cancelWith({ kind: 'not-sent', reason: 'not-accepted' })).toEqual({ kind: 'not-sent', reason: 'not-accepted' });
    expect(await cancelWith({ kind: 'not-sent', reason: 'ended' })).toEqual({ kind: 'not-sent', reason: 'ended' });
  });

  it('hands the order key it was given to the gateway', async () => {
    const cancel = vi.fn((_key: string): Promise<CancelResult> => Promise.resolve({ kind: 'canceled' }));
    const svc = createTicketService(setup({ gateway: { place: () => Promise.resolve({ kind: 'refused', reason: 'stopped' }), cancel } }).o);
    await svc.cancel(KEY);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(KEY);
  });

  it('is not confirmed when the gateway rejects, and not sent after stop', async () => {
    expect(await cancelWith(new Error('x'))).toEqual({ kind: 'not-confirmed' });
    const svc = createTicketService(setup().o);
    svc.stop();
    expect(await svc.cancel(KEY)).toEqual({ kind: 'not-sent', reason: 'stopped' });
  });
});

describe('close and put-back', () => {
  const closeWith = (r: OneActionCloseResult | Error, offered = 0) =>
    createTicketService(
      setup({
        oneClose: {
          close: () => (r instanceof Error ? Promise.reject(r) : Promise.resolve(r)),
          putBack: () => Promise.resolve({ kind: 'none' }),
          offered: () => offered,
        },
      }).o,
    ).close(T);

  it('calls the Close once with the ticker alone: no press and no option (one press of Close sends it, fluffyfiesta\'s decision 15, cut 1)', async () => {
    const s = setup();
    await createTicketService(s.o).close(T);
    expect(s.closeCalls).toEqual([{ ticker: T, rest: [] }]);
  });

  it('maps the Close results', async () => {
    expect(await closeWith({ kind: 'refused', reason: 'busy' })).toEqual({ kind: 'refused', reason: 'busy' });
    // The Close's refusal with no subaccount reaches the window as the gateway's code, which the window words alike.
    expect(await closeWith({ kind: 'refused', reason: 'no-subaccount' })).toEqual({ kind: 'refused', reason: 'no-subaccount' });
    expect(await closeWith({ kind: 'flat', fractionLeft: true })).toEqual({ kind: 'flat', fractionLeft: true });
    expect(await closeWith({ kind: 'blocked' })).toEqual({ kind: 'blocked' });
    expect(await closeWith({ kind: 'not-placed', result: { kind: 'refused', reason: 'slippage' }, putBack: 2 })).toEqual({ kind: 'not-placed', reason: 'slippage', putBack: 2 });
    expect(await closeWith({ kind: 'not-placed', result: { kind: 'not-placed', orderKey: KEY, code: 'some_code' }, putBack: 1 })).toEqual({ kind: 'not-placed', reason: 'some_code', putBack: 1 });
    // An unknown result: the close may have gone and filled, so it is never "not placed".
    expect(await closeWith({ kind: 'not-placed', result: { kind: 'unknown', orderKey: KEY }, putBack: 3 })).toEqual({ kind: 'unknown', putBack: 3 });
    expect(await closeWith({ kind: 'not-placed', result: { kind: 'unknown', orderKey: KEY, code: 'insufficient_shard_balance' }, putBack: 3 })).toEqual({
      kind: 'unknown',
      putBack: 3,
      code: 'insufficient_shard_balance',
    });
    expect(await closeWith({ kind: 'not-placed', result: { kind: 'unknown', orderKey: KEY, code: 'KX-1' }, putBack: 3 })).toEqual({ kind: 'unknown', putBack: 3 });
    // Anything the mapping does not recognise fails closed to unknown, never placed.
    expect(await closeWith({ kind: 'surprise' } as unknown as OneActionCloseResult, 2)).toEqual({ kind: 'unknown', putBack: 2 });
    expect(await closeWith({ kind: 'not-placed', result: { kind: 'placed', orderKey: KEY, orderId: 'o' }, putBack: 1 })).toEqual({ kind: 'unknown', putBack: 1 });
    expect(await closeWith({ kind: 'placed', orderKey: KEY, filled: 100, left: 0, fractionLeft: false, putBack: 0 })).toEqual({ kind: 'placed', filled: 100, left: 0, fractionLeft: false, putBack: 0 });
    expect(await closeWith({ kind: 'placed', orderKey: KEY, filled: undefined, left: undefined, fractionLeft: true, putBack: 3 })).toEqual({ kind: 'placed', filled: null, left: null, fractionLeft: true, putBack: 3 });
  });

  it('says unknown when the Close throws, and refuses after stop', async () => {
    expect(await closeWith(new Error('secret-detail'), 2)).toEqual({ kind: 'unknown', putBack: 2 });
    const s = setup();
    const svc = createTicketService(s.o);
    svc.stop();
    expect(await svc.close(T)).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(s.closeCalls).toEqual([]);
  });

  const putBackWith = (r: PutBackResult | Error) =>
    createTicketService(
      setup({
        oneClose: {
          close: () => Promise.resolve({ kind: 'blocked' }),
          putBack: () => (r instanceof Error ? Promise.reject(r) : Promise.resolve(r)),
          offered: () => 0,
        },
      }).o,
    ).putBack(T);

  it('maps the put-back: none, refused, and the counts of a done one', async () => {
    expect(await putBackWith({ kind: 'none' })).toEqual({ kind: 'none' });
    expect(await putBackWith({ kind: 'refused', reason: 'busy' })).toEqual({ kind: 'refused', reason: 'busy' });
    expect(await putBackWith({ kind: 'refused', reason: 'no-subaccount' })).toEqual({ kind: 'refused', reason: 'no-subaccount' });
    expect(
      await putBackWith({
        kind: 'done',
        results: [
          { kind: 'placed', orderKey: KEY, orderId: 'o1' },
          { kind: 'placed', orderKey: KEY, orderId: 'o2' },
          { kind: 'refused', reason: 'never-flip' },
          { kind: 'not-placed', orderKey: KEY, code: 'c' },
          { kind: 'unknown', orderKey: KEY },
        ],
        dropped: 4,
      }),
    ).toEqual({ kind: 'done', placed: 2, refused: 2, dropped: 4, unknown: 1 });
    expect(await putBackWith({ kind: 'done', results: [], dropped: 1 })).toEqual({ kind: 'done', placed: 0, refused: 0, dropped: 1, unknown: 0 });
    // Unknown outcomes are counted, each: those orders may rest.
    expect(
      await putBackWith({ kind: 'done', results: [{ kind: 'unknown', orderKey: KEY }, { kind: 'unknown', orderKey: KEY }, { kind: 'placed', orderKey: KEY, orderId: 'o' }], dropped: 0 }),
    ).toEqual({ kind: 'done', placed: 1, refused: 0, dropped: 0, unknown: 2 });
  });

  it('refuses a put-back that throws, and after stop', async () => {
    expect(await putBackWith(new Error('x'))).toEqual({ kind: 'refused', reason: 'unknown' });
    const svc = createTicketService(setup().o);
    svc.stop();
    expect(await svc.putBack(T)).toEqual({ kind: 'refused', reason: 'stopped' });
  });
});

describe('subscribe', () => {
  const pushes = (): { states: TicketState[]; push: (s: TicketState) => void } => {
    const states: TicketState[] = [];
    return { states, push: (s) => void states.push(s) };
  };

  it('pushes the state at once: the signed position, improvedbroccoli\'s own open orders in YES terms, and what is offered', async () => {
    const s = setup({
      positions: (ev) => {
        expect(ev).toBe(EV);
        return Promise.resolve({ markets: [positionOf(-300), positionOf(500, T2)], events: [] });
      },
      ledger: {
        dayCost: () => Promise.resolve(0),
        latestLocalDate: () => Promise.resolve(undefined),
        openOrders: () =>
          Promise.resolve([
            orderOf({ orderKey: 'a', bookSide: 'bid', yesPrice: 4500, count: 100, state: 'accepted' }),
            orderOf({ orderKey: 'b', bookSide: 'ask', yesPrice: 7000, count: 200, state: 'cancel-asked' }),
          ]),
      },
      oneClose: { close: () => Promise.resolve({ kind: 'blocked' }), putBack: () => Promise.resolve({ kind: 'none' }), offered: () => 2 },
    });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    const orders = [
      { orderKey: 'a', side: 'yes', action: 'buy', price: 4500, count: 100, state: 'accepted' },
      { orderKey: 'b', side: 'yes', action: 'sell', price: 7000, count: 200, state: 'cancel-asked' },
    ];
    // The orders first (no position known yet), then again with the position once it arrives.
    expect(states).toEqual([
      { position: null, orders, others: 0, elsewhere: [], offered: 2 },
      { position: -300, orders, others: 0, elsewhere: [], offered: 2 },
    ]);
  });

  it('pushes the orders as soon as the store answers, even when the positions read is slow, then again with the position', async () => {
    let resolvePositions: ((p: Positions) => void) | undefined;
    const s = setup({
      positions: () => new Promise<Positions>((resolve) => (resolvePositions = resolve)),
      ledger: { dayCost: () => Promise.resolve(0), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve([orderOf({ orderKey: 'a' })]) },
    });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    expect(states).toHaveLength(1);
    expect(states[0]?.position).toBeNull();
    expect(states[0]?.orders.map((x) => x.orderKey)).toEqual(['a']);
    resolvePositions!({ markets: [positionOf(250)], events: [] });
    await flush();
    expect(states).toHaveLength(2);
    expect(states[1]).toMatchObject({ position: 250, orders: [{ orderKey: 'a' }] });
    // The next read pushes the orders with the last known position, and once more only if the position changed.
    s.timers.fire(TICKET_POLL_MS);
    await flush();
    expect(states).toHaveLength(3);
    expect(states[2]?.position).toBe(250);
    resolvePositions!({ markets: [positionOf(250)], events: [] });
    await flush();
    expect(states).toHaveLength(3);
  });

  it('takes a market out of the positions as 0 and reads its event once', async () => {
    const market = vi.fn(() => Promise.resolve(marketOf()));
    const s = setup({ market });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    expect(states.map((x) => x.position)).toEqual([null, 0]);
    s.timers.fire(TICKET_POLL_MS);
    await flush();
    expect(states.map((x) => x.position)).toEqual([null, 0, 0]);
    expect(market).toHaveBeenCalledTimes(1);
  });

  it('pushes a null position when the market read is not the market asked for', async () => {
    const s = setup({ market: () => Promise.resolve(marketOf({ ticker: T2 })), positions: () => Promise.resolve({ markets: [positionOf(100)], events: [] }) });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    expect(states).toEqual([{ position: null, orders: [], others: 0, elsewhere: [], offered: 0 }]);
  });

  it('counts the store\'s open orders in the market that improvedbroccoli did not place as `others`, and keeps ended ones out', async () => {
    const s = setup({
      ledger: {
        dayCost: () => Promise.resolve(0),
        latestLocalDate: () => Promise.resolve(undefined),
        openOrders: () =>
          Promise.resolve([
            orderOf({ orderKey: 'mine' }),
            orderOf({ orderKey: 'x1', source: 'kalshi' }),
            orderOf({ orderKey: 'x2', source: 'kalshi', state: 'unknown' }),
            orderOf({ orderKey: 'x-ended', source: 'kalshi', state: 'canceled' }),
            orderOf({ orderKey: 'x-market', source: 'kalshi', ticker: T2 }),
            orderOf({ orderKey: 'x-account', source: 'kalshi', subaccount: 2 }),
          ]),
      },
    });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    expect(states[0]?.others).toBe(2);
    expect(states[0]?.orders.map((x) => x.orderKey)).toEqual(['mine']);
  });

  it('lists the orders placed elsewhere in YES terms, with no key on a row, and not the ones that are improvedbroccoli\'s, ended, in another market or in another account', async () => {
    const s = setup({
      ledger: {
        dayCost: () => Promise.resolve(0),
        latestLocalDate: () => Promise.resolve(undefined),
        openOrders: () =>
          Promise.resolve([
            orderOf({ orderKey: 'mine' }),
            orderOf({ orderKey: 'x1', source: 'kalshi', bookSide: 'bid', yesPrice: 2500, count: 100, state: 'accepted' }),
            orderOf({ orderKey: 'x2', source: 'kalshi', bookSide: 'ask', yesPrice: 6000, count: 300, state: 'unknown' }),
            orderOf({ orderKey: 'x-ended', source: 'kalshi', state: 'executed' }),
            orderOf({ orderKey: 'x-market', source: 'kalshi', ticker: T2 }),
            orderOf({ orderKey: 'x-account', source: 'kalshi', subaccount: 2 }),
          ]),
      },
    });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    expect(states[0]?.others).toBe(2);
    expect(states[0]?.elsewhere).toEqual([
      { side: 'yes', action: 'buy', price: 2500, count: 100, state: 'accepted' },
      { side: 'yes', action: 'sell', price: 6000, count: 300, state: 'unknown' },
    ]);
    for (const row of states[0]?.elsewhere ?? []) {
      expect(Object.keys(row).sort()).toEqual(['action', 'count', 'price', 'side', 'state']);
      expect('orderKey' in row).toBe(false);
    }
    // improvedbroccoli's own order still has its key, and every push carries the same list.
    expect(states[0]?.orders.map((x) => x.orderKey)).toEqual(['mine']);
    expect(states[states.length - 1]?.elsewhere).toEqual(states[0]?.elsewhere);
  });

  it('lists at most the newest 20 of the orders placed elsewhere, in the store\'s order, while `others` counts them all', async () => {
    const many = Array.from({ length: 25 }, (_, i) => orderOf({ orderKey: `x${i}`, source: 'kalshi', yesPrice: 1000 + i * 100 }));
    const s = setup({ ledger: { dayCost: () => Promise.resolve(0), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve(many) } });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    expect(states[0]?.others).toBe(25);
    expect(states[0]?.elsewhere).toHaveLength(20);
    // The last 20 of the 25 (x5 to x24), oldest of those first: the newest one is listed, the five oldest only counted.
    expect(states[0]?.elsewhere.map((x) => x.price)).toEqual(Array.from({ length: 20 }, (_, i) => 1000 + (i + 5) * 100));
    // Exactly 20 are all listed.
    const exact = setup({ ledger: { dayCost: () => Promise.resolve(0), latestLocalDate: () => Promise.resolve(undefined), openOrders: () => Promise.resolve(many.slice(0, 20)) } });
    const b = pushes();
    createTicketService(exact.o).subscribe(T, b.push);
    await flush();
    expect(b.states[0]).toMatchObject({ others: 20 });
    expect(b.states[0]?.elsewhere).toHaveLength(20);
    expect(b.states[0]?.elsewhere.map((x) => x.price)).toEqual(Array.from({ length: 20 }, (_, i) => 1000 + i * 100));
  });

  it('keeps out the orders of other markets, other sources, other accounts, and ended ones', async () => {
    const s = setup({
      ledger: {
        dayCost: () => Promise.resolve(0),
        latestLocalDate: () => Promise.resolve(undefined),
        openOrders: () =>
          Promise.resolve([
            orderOf({ orderKey: 'mine' }),
            orderOf({ orderKey: 'other-market', ticker: T2 }),
            orderOf({ orderKey: 'other-source', source: 'kalshi' }),
            orderOf({ orderKey: 'other-account', subaccount: 1 }),
            orderOf({ orderKey: 'refused', state: 'refused' }),
            orderOf({ orderKey: 'canceled', state: 'canceled' }),
            orderOf({ orderKey: 'executed', state: 'executed' }),
            orderOf({ orderKey: 'unknown', state: 'unknown' }),
            orderOf({ orderKey: 'committed', state: 'committed' }),
          ]),
      },
    });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    expect(states[0]?.orders.map((x) => x.orderKey)).toEqual(['mine', 'unknown', 'committed']);
    expect(states[0]?.others).toBe(1);
  });

  it('shows the trading account\'s orders and reads its positions: with account 4, an order of account 0 is not shown, one of account 4 is (KaDesk\'s decision 57)', async () => {
    const reads: [string, number][] = [];
    const s = setup({
      account: () => 4,
      positions: (ev, sub) => {
        reads.push([ev, sub]);
        return Promise.resolve({ markets: [positionOf(40)], events: [] });
      },
      ledger: {
        dayCost: () => Promise.resolve(0),
        latestLocalDate: () => Promise.resolve(undefined),
        openOrders: () =>
          Promise.resolve([
            orderOf({ orderKey: 'primary-mine', subaccount: 0 }),
            orderOf({ orderKey: 'primary-other', subaccount: 0, source: 'kalshi' }),
            orderOf({ orderKey: 'sub-mine', subaccount: 4 }),
            orderOf({ orderKey: 'sub-other', subaccount: 4, source: 'kalshi' }),
            orderOf({ orderKey: 'sub-5', subaccount: 5 }),
          ]),
      },
    });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    expect(states[0]?.orders.map((x) => x.orderKey)).toEqual(['sub-mine']);
    expect(states[0]?.others).toBe(1);
    expect(states[0]?.elsewhere).toHaveLength(1);
    expect(states[states.length - 1]?.position).toBe(40);
    expect(reads).toEqual([[EV, 4]]);
  });

  it('shows no stored order and reads no position when no account is set (undefined, a throw, or not an integer 0 to 63)', async () => {
    for (const account of [() => undefined, () => { throw new Error('x'); }, () => 64, () => 1.5, () => -1] as (() => number | undefined)[]) {
      const positions = vi.fn(() => Promise.resolve({ markets: [positionOf(10)], events: [] }));
      const s = setup({
        account,
        positions,
        ledger: {
          dayCost: () => Promise.resolve(0),
          latestLocalDate: () => Promise.resolve(undefined),
          openOrders: () => Promise.resolve([orderOf({ orderKey: 'a', subaccount: 0 }), orderOf({ orderKey: 'b', source: 'kalshi', subaccount: 0 })]),
        },
      });
      const { states, push } = pushes();
      createTicketService(s.o).subscribe(T, push);
      await flush();
      expect(states).toEqual([{ position: null, orders: [], others: 0, elsewhere: [], offered: 0 }]);
      expect(positions).not.toHaveBeenCalled();
    }
  });

  it('pushes a position that cannot be read as null: the market, the positions, a malformed list, or a deadline', async () => {
    for (const over of [
      { positions: () => Promise.reject(new Error('x')) },
      { market: () => Promise.reject(new Error('x')) },
      { positions: () => Promise.resolve({ markets: [{ ticker: T, position: 1.5 }], events: [] } as unknown as Positions) },
      { positions: () => Promise.resolve({ markets: [positionOf(100), positionOf(200)], events: [] }) },
      { positions: () => Promise.resolve(undefined as unknown as Positions) },
    ] as Partial<TicketServiceOptions>[]) {
      const s = setup(over);
      const { states, push } = pushes();
      createTicketService(s.o).subscribe(T, push);
      await flush();
      expect(states).toEqual([{ position: null, orders: [], others: 0, elsewhere: [], offered: 0 }]);
    }
    const s = setup({ positions: () => new Promise<Positions>(() => undefined) });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    s.timers.fire(TICKET_READ_DEADLINE_MS);
    await flush();
    expect(states).toEqual([{ position: null, orders: [], others: 0, elsewhere: [], offered: 0 }]);
  });

  it('pushes nothing when the orders cannot be read, says so once, and goes on when they can', async () => {
    let fail = true;
    const s = setup({
      ledger: {
        dayCost: () => Promise.resolve(0),
        latestLocalDate: () => Promise.resolve(undefined),
        openOrders: () => (fail ? Promise.reject(new Error('secret-detail')) : Promise.resolve([])),
      },
    });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    s.timers.fire(TICKET_POLL_MS);
    await flush();
    expect(states).toEqual([]);
    expect(s.logs).toEqual(['ticket: the market state could not be read']);
    fail = false;
    s.timers.fire(TICKET_POLL_MS);
    await flush();
    expect(states).toHaveLength(1);
  });

  it('reads again 300 ms after a change that names its market, or none, and not for another market', async () => {
    const orders = vi.fn(() => Promise.resolve([] as CommittedOrder[]));
    const s = setup({ ledger: { dayCost: () => Promise.resolve(0), latestLocalDate: () => Promise.resolve(undefined), openOrders: orders } });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    // The first read pushes twice: the orders, then the position.
    expect(states).toHaveLength(2);
    s.changed(T2);
    expect(s.timers.pending(TICKET_REFRESH_MS)).toBe(0);
    expect(s.timers.pending(TICKET_LATE_REFRESH_MS)).toBe(0);
    s.changed(T);
    s.changed(undefined);
    expect(s.timers.pending(TICKET_REFRESH_MS)).toBe(1);
    await flush();
    expect(states).toHaveLength(2);
    s.timers.fire(TICKET_REFRESH_MS);
    await flush();
    expect(states).toHaveLength(3);
    s.changed(undefined);
    s.timers.fire(TICKET_REFRESH_MS);
    await flush();
    expect(states).toHaveLength(4);
  });

  it('reads the position again 2 s after an order change as well, a new change starting the 2 s again', async () => {
    const positions = vi.fn(() => Promise.resolve({ markets: [], events: [] } as Positions));
    const s = setup({ positions });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    expect(positions).toHaveBeenCalledTimes(1);
    s.changed(T);
    // Two changes leave one 2 s timer pending: the first one was cleared.
    s.changed(undefined);
    expect(s.timers.pending(TICKET_LATE_REFRESH_MS)).toBe(1);
    s.timers.fire(TICKET_REFRESH_MS);
    await flush();
    expect(positions).toHaveBeenCalledTimes(2);
    s.timers.fire(TICKET_LATE_REFRESH_MS);
    await flush();
    expect(positions).toHaveBeenCalledTimes(3);
    expect(states.length).toBeGreaterThanOrEqual(4);
    // A change for another market starts nothing.
    s.changed(T2);
    expect(s.timers.pending(TICKET_LATE_REFRESH_MS)).toBe(0);
  });

  it('reads again every 5 s, whatever happens', async () => {
    const s = setup();
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    for (let i = 0; i < 3; i++) {
      s.timers.fire(TICKET_POLL_MS);
      await flush();
    }
    expect(states).toHaveLength(5);
  });

  it('never makes two reads at once: a request during a read makes one more when it ends', async () => {
    const releases: (() => void)[] = [];
    let active = 0;
    let most = 0;
    let reads = 0;
    const s = setup({
      ledger: {
        dayCost: () => Promise.resolve(0),
        latestLocalDate: () => Promise.resolve(undefined),
        openOrders: () => {
          reads++;
          active++;
          most = Math.max(most, active);
          return new Promise<CommittedOrder[]>((resolve) => {
            releases.push(() => {
              active--;
              resolve([]);
            });
          });
        },
      },
    });
    const { states, push } = pushes();
    createTicketService(s.o).subscribe(T, push);
    await flush();
    expect(reads).toBe(1);
    // A poll and two changes while the first read is out.
    s.timers.fire(TICKET_POLL_MS);
    s.changed(T);
    s.timers.fire(TICKET_REFRESH_MS);
    await flush();
    expect(reads).toBe(1);
    releases.shift()!();
    await flush();
    expect(reads).toBe(2);
    expect(states).toHaveLength(2); // the first read's orders, then its position
    releases.shift()!();
    await flush();
    expect(reads).toBe(2);
    expect(states).toHaveLength(3); // the second read's orders: the position has not changed
    expect(most).toBe(1);
  });

  it('stops when unsubscribed: no push for a read in flight, no timer, no listener', async () => {
    let resolveOrders: (() => void) | undefined;
    const s = setup({
      ledger: {
        dayCost: () => Promise.resolve(0),
        latestLocalDate: () => Promise.resolve(undefined),
        openOrders: () => new Promise<CommittedOrder[]>((resolve) => (resolveOrders = () => resolve([]))),
      },
    });
    const { states, push } = pushes();
    const off = createTicketService(s.o).subscribe(T, push);
    await flush();
    s.changed(T);
    expect(s.listeners.size).toBe(1);
    off();
    expect(s.listeners.size).toBe(0);
    expect(s.timers.live()).toBe(1); // only the read's own deadline is still pending
    resolveOrders!();
    await flush();
    expect(states).toEqual([]);
    s.timers.fire(TICKET_POLL_MS);
    s.timers.fire(TICKET_REFRESH_MS);
    await flush();
    expect(states).toEqual([]);
    off(); // a second call changes nothing
  });

  it('stop() ends every subscription and a later subscribe pushes nothing', async () => {
    const s = setup();
    const svc = createTicketService(s.o);
    const a = pushes();
    const b = pushes();
    svc.subscribe(T, a.push);
    svc.subscribe(T2, b.push);
    await flush();
    expect(a.states).toHaveLength(2);
    expect(b.states).toHaveLength(1); // the fake market read is T's, so T2's position stays null: one push
    svc.stop();
    expect(s.listeners.size).toBe(0);
    s.timers.fire(TICKET_POLL_MS);
    await flush();
    expect(a.states).toHaveLength(2);
    expect(b.states).toHaveLength(1);
    const c = pushes();
    svc.subscribe(T, c.push)();
    await flush();
    expect(c.states).toEqual([]);
    expect(s.listeners.size).toBe(0);
  });

  it('goes on when a push throws', async () => {
    const s = setup();
    const states: TicketState[] = [];
    createTicketService(s.o).subscribe(T, (st) => {
      states.push(st);
      throw new Error('secret-detail');
    });
    await flush();
    s.timers.fire(TICKET_POLL_MS);
    await flush();
    expect(states).toHaveLength(3); // the first read pushes twice (the orders, then the position), the poll's read once
    expect(s.logs).toEqual(Array(3).fill('ticket: the state could not be pushed'));
  });
});

describe('the lines', () => {
  it('carry no ticker, price, ID or key', async () => {
    const boom = new Error(`${T} ${KEY} oid-secret 5000`);
    const s = setup({
      market: () => Promise.reject(boom),
      gateway: { place: () => Promise.reject(boom), cancel: () => Promise.reject(boom) },
      oneClose: { close: () => Promise.reject(boom), putBack: () => Promise.reject(boom), offered: () => 0 },
      ledger: { dayCost: () => Promise.reject(boom), latestLocalDate: () => Promise.reject(boom), openOrders: () => Promise.reject(boom) },
      positions: () => Promise.reject(boom),
      feeOf: () => Promise.reject(boom),
    });
    const svc = createTicketService(s.o);
    await svc.preview(BUY_YES);
    await svc.place(BUY_YES);
    await svc.cancel(KEY);
    await svc.close(T);
    await svc.putBack(T);
    svc.subscribe(T, () => undefined);
    await flush();
    svc.stop();
    expect(s.logs.length).toBeGreaterThan(0);
    for (const line of s.logs) {
      expect(line).toMatch(/^ticket: [a-z0-9 -]+$/);
      expect(line).not.toContain(T);
      expect(line).not.toContain(KEY);
      expect(line).not.toContain('oid-secret');
      expect(line).not.toMatch(/\d/);
    }
  });

  it('survive a log that throws', async () => {
    const s = setup({
      gateway: { place: () => Promise.reject(new Error('x')), cancel: () => Promise.resolve({ kind: 'canceled' }) },
      log: () => {
        throw new Error('x');
      },
    });
    expect(await createTicketService(s.o).place(BUY_YES)).toEqual({ kind: 'unknown' });
  });
});

describe('take (Kenning\'s decision 46)', () => {
  const TAKE_BUY: TicketIntent = { ticker: T, side: 'yes', action: 'buy', price: 5100, count: 200 };
  const PLACED: PlaceResult = { kind: 'placed', orderKey: KEY, orderId: 'oid-secret' };
  const readOf = (status: string, fillCount: number): KalshiOrder =>
    ({ orderId: 'oid-secret', clientOrderId: KEY, ticker: T, bookSide: 'bid', status, yesPrice: 5100, fillCount, remainingCount: 0, initialCount: 200 }) as KalshiOrder;
  const takeWith = async (r: PlaceResult | Error, seen: KalshiOrder | undefined | Error = readOf('executed', 200), extra: Partial<TicketServiceOptions> = {}) => {
    const placed: unknown[] = [];
    const s = setup({
      gateway: {
        place: (i) => {
          placed.push(i);
          return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
        },
        cancel: () => Promise.resolve({ kind: 'canceled' }),
      },
      readOrder: () => (seen instanceof Error ? Promise.reject(seen) : Promise.resolve(seen)),
      ...extra,
    });
    return { s, placed, result: await createTicketService({ ...s.o, setTimer: (fn, ms) => (ms === 1000 ? (queueMicrotask(fn), 0) : s.o.setTimer?.(fn, ms)) }).take(TAKE_BUY) };
  };

  it('hands the gateway the five fields at the limit with the take, no confirmation flag, no press and nothing a caller adds, and watches then releases the book', async () => {
    const evil = { ...TAKE_BUY, close: true, closingOnly: true, confirm: true, extraPress: true, noConfirmation: true } as unknown as TicketIntent;
    // Shown at 51 cents with the best ask at 60: the limit is 3 cents of the market's 1-cent grid through 51 cents.
    const wanted = { ticker: T, side: 'yes', action: 'buy', price: 5400, count: 200, take: true };
    const a = await takeWith(PLACED);
    expect(a.placed).toEqual([wanted]);
    expect(a.s.watched).toEqual([T]);
    expect(a.s.released).toEqual([T]);
    const e = setup({ readOrder: () => Promise.resolve(readOf('executed', 200)) });
    await createTicketService(e.o).take(evil);
    expect(e.placed).toEqual([wanted]);
  });

  it('reads the order back and says filled, partial or none with the counts, and the limit it handed the gateway', async () => {
    expect((await takeWith(PLACED, readOf('executed', 200))).result).toEqual({ kind: 'filled', filled: 200, left: 0, limit: 5400 });
    expect((await takeWith(PLACED, readOf('canceled', 100))).result).toEqual({ kind: 'partial', filled: 100, left: 100, limit: 5400 });
    expect((await takeWith(PLACED, readOf('canceled', 0))).result).toEqual({ kind: 'none', limit: 5400 });
  });

  it('reads the order by its key, the trading account and the market', async () => {
    const calls: unknown[][] = [];
    await takeWith(PLACED, undefined, {
      readOrder: (...a) => {
        calls.push(a);
        return Promise.resolve(readOf('executed', 200));
      },
      account: () => 3,
    });
    expect(calls).toEqual([[T, KEY, 3]]);
  });

  it('keeps reading while the order is resting, a second apart, and says unreadable (placed) when it never ends', async () => {
    const readOrder = vi.fn(() => Promise.resolve(readOf('resting', 0)));
    const s = setup({ gateway: { place: () => Promise.resolve(PLACED), cancel: () => Promise.resolve({ kind: 'canceled' }) }, readOrder });
    const pending = createTicketService(s.o).take(TAKE_BUY);
    for (let i = 0; i < 8; i++) {
      await flush();
      s.timers.fire(1000);
    }
    expect(await pending).toEqual({ kind: 'unreadable', placed: true, limit: 5400 });
    expect(readOrder.mock.calls.length).toBe(CLOSE_READBACK_TRIES);
  });

  it('says unreadable (placed) when the read fails, the count cannot be used, or there is no way to read', async () => {
    expect((await takeWith(PLACED, new Error('boom'))).result).toEqual({ kind: 'unreadable', placed: true, limit: 5400 });
    expect((await takeWith(PLACED, readOf('executed', 300))).result).toEqual({ kind: 'unreadable', placed: true, limit: 5400 });
    expect((await takeWith(PLACED, readOf('executed', Number.NaN))).result).toEqual({ kind: 'unreadable', placed: true, limit: 5400 });
    expect((await takeWith(PLACED, undefined, { readOrder: undefined })).result).toEqual({ kind: 'unreadable', placed: true, limit: 5400 });
    expect((await takeWith(PLACED, readOf('executed', 200), { account: () => undefined })).result).toEqual({ kind: 'unreadable', placed: true, limit: 5400 });
  });

  it('maps the gateway answers: refused with its reason and no limit, not placed with its code, unknown (with a plain code), each sent one with its limit; nothing is read back', async () => {
    const reads = vi.fn(() => Promise.resolve(readOf('executed', 200)));
    const answer = async (r: PlaceResult | Error) => (await takeWith(r, undefined, { readOrder: reads })).result;
    expect(await answer({ kind: 'refused', reason: 'not-crossing' })).toStrictEqual({ kind: 'refused', reason: 'not-crossing' });
    expect(await answer({ kind: 'refused', reason: 'identical' })).toStrictEqual({ kind: 'refused', reason: 'identical' });
    expect(await answer({ kind: 'not-placed', orderKey: KEY, code: 'invalid_order' })).toEqual({ kind: 'not-placed', code: 'invalid_order', limit: 5400 });
    expect(await answer({ kind: 'unknown', orderKey: KEY })).toEqual({ kind: 'unknown', limit: 5400 });
    expect(await answer({ kind: 'unknown', orderKey: KEY, code: 'insufficient_shard_balance' })).toEqual({ kind: 'unknown', code: 'insufficient_shard_balance', limit: 5400 });
    expect(await answer({ kind: 'unknown', orderKey: KEY, code: 'KX-1' })).toEqual({ kind: 'unknown', limit: 5400 });
    // A gateway that throws may have sent it, at the limit it was handed.
    expect(await answer(new Error('secret-detail'))).toEqual({ kind: 'unknown', limit: 5400 });
    expect(reads).not.toHaveBeenCalled();
  });

  it('refuses after stop, and when the book cannot be watched', async () => {
    const s = setup();
    const svc = createTicketService(s.o);
    svc.stop();
    expect(await svc.take(TAKE_BUY)).toEqual({ kind: 'refused', reason: 'stopped' });
    expect(s.placed).toEqual([]);
    const w = setup({
      watchBook: () => {
        throw new Error('no');
      },
    });
    expect(await createTicketService(w.o).take(TAKE_BUY)).toEqual({ kind: 'refused', reason: 'book-not-watched' });
    expect(w.placed).toEqual([]);
  });

  describe('the slippage limit (fluffyfiesta\'s decisions 15 cut 3, 26 point 3 and 28)', () => {
    const TIGHT = bookOf({ bestBid: 4900, bestAsk: 5100 });
    /** The take of `intent` with `over` in place: what the gateway was handed (nothing when it was refused first) and the answer. */
    const press = async (intent: TicketIntent, over: Partial<TicketServiceOptions>) => {
      const s = setup({ book: () => TIGHT, ...over });
      return { placed: s.placed, result: await createTicketService(s.o).take(intent) };
    };
    const priceOn = async (intent: TicketIntent, book: GatewayBook) => (await press(intent, { book: () => book })).placed.map((i) => (i as TicketIntent).price);

    it('counts from the better for the owner of the price shown and the best opposite price now: when the ask rose, and when it fell', async () => {
      // A YES buy shown at 51 cents: the ask rose to 53, so 3 ticks through 51 (not 53); it fell to 48, so 3 ticks through 48 (not 51).
      expect(await priceOn(TAKE_BUY, bookOf({ bestBid: 4900, bestAsk: 5300 }))).toEqual([5400]);
      expect(await priceOn(TAKE_BUY, bookOf({ bestBid: 4500, bestAsk: 4800 }))).toEqual([5100]);
      // A YES sell shown at 49 cents: the bid fell to 47, so through 49; it rose to 51, so through 51.
      const sell: TicketIntent = { ...TAKE_BUY, action: 'sell', price: 4900 };
      expect(await priceOn(sell, bookOf({ bestBid: 4700, bestAsk: 5000 }))).toEqual([4600]);
      expect(await priceOn(sell, bookOf({ bestBid: 5100, bestAsk: 5300 }))).toEqual([4800]);
    });

    it("hands the gateway the limit in the order side's own terms: a YES buy up from the ask, a YES sell down from the bid, a NO order at $1 less its YES limit", async () => {
      expect(await priceOn(TAKE_BUY, TIGHT)).toEqual([5400]);
      expect(await priceOn({ ...TAKE_BUY, action: 'sell', price: 4900 }, TIGHT)).toEqual([4600]);
      // A NO buy at 51 cents is a YES ask at 49: its YES limit is 46 cents, so 54 cents of NO. A NO sell at 49 cents is a YES bid at 51: 54 cents of YES, 46 of NO.
      expect(await priceOn({ ...TAKE_BUY, side: 'no', price: 5100 }, TIGHT)).toEqual([5400]);
      expect(await priceOn({ ...TAKE_BUY, side: 'no', action: 'sell', price: 4900 }, TIGHT)).toEqual([4600]);
      // Near the grid's end it is fewer ticks: only 99 cents is left above an ask at 98.
      expect(await priceOn({ ...TAKE_BUY, price: 9800 }, bookOf({ bestBid: 9700, bestAsk: 9800 }))).toEqual([9900]);
    });

    it("answers with the limit it handed the gateway, not the preview's, when the book moved between the two: a YES buy and a NO sell", async () => {
      const fell = bookOf({ bestBid: 4500, bestAsk: 4800 });
      const cases: [TicketIntent, number, number][] = [
        // A YES buy shown at 51 cents: previewed on an ask at 51 (54 cents), pressed after the ask fell to 48 (51 cents).
        [{ ...TAKE_BUY, count: 100 }, 5400, 5100],
        // A NO sell shown at 49 cents is a YES bid at 51: previewed on an ask at 51 (54 cents of YES, 46 of NO), pressed after it fell to 48 (51 of YES, 49 of NO).
        [{ ...TAKE_BUY, side: 'no', action: 'sell', price: 4900, count: 100 }, 4600, 4900],
      ];
      for (const [intent, previewed, sent] of cases) {
        let book = TIGHT;
        const s = setup({ book: () => book, readOrder: () => Promise.resolve({ ...readOf('executed', 100), initialCount: 100 }) });
        const svc = createTicketService(s.o);
        expect(await svc.preview(intent, true)).toMatchObject({ kind: 'ok', slippage: { kind: 'limit', price: previewed } });
        book = fell;
        expect(await svc.take(intent)).toEqual({ kind: 'filled', filled: 100, left: 0, limit: sent });
        expect(s.placed).toMatchObject([{ price: sent }]);
      }
    });

    it('refuses before the gateway, sending nothing and claiming no limit: no live book, an unreadable, crossed or locked book, an empty opposite side, no grid, a malformed intent', async () => {
      const refusedWith = async (reason: string, intent: TicketIntent, over: Partial<TicketServiceOptions>) => {
        const r = await press(intent, over);
        expect(r.result).toStrictEqual({ kind: 'refused', reason });
        expect(r.placed).toEqual([]);
      };
      const throws = (): GatewayBook => {
        throw new Error('no');
      };
      const notLive = [undefined, bookOf({ feedLive: false }), bookOf({ reliable: false }), bookOf({ silentMs: FEED_SILENCE_LIMIT_MS + 1 }), bookOf({ silentMs: undefined })];
      for (const book of notLive) await refusedWith('book-not-live', TAKE_BUY, { book: () => book });
      await refusedWith('book-not-live', TAKE_BUY, { book: throws });
      const unreadable = [bookOf({ bestBid: 'x' as never }), bookOf({ bestAsk: undefined as never }), bookOf({ bestBid: 5100, bestAsk: 4900 }), bookOf({ bestBid: 5000, bestAsk: 5000 })];
      for (const book of unreadable) await refusedWith('book-not-live', TAKE_BUY, { book: () => book });
      await refusedWith('nothing-to-fill', TAKE_BUY, { book: () => bookOf({ bestBid: 4900, bestAsk: null }) });
      await refusedWith('nothing-to-fill', { ...TAKE_BUY, action: 'sell', price: 4900 }, { book: () => bookOf({ bestBid: null, bestAsk: 5100 }) });
      // No grid to count on: none, an empty one, one that throws when read, the best ask off it, a market read that fails or is another market's.
      for (const priceRanges of [undefined, [], [null]]) await refusedWith('off-grid', TAKE_BUY, { market: () => Promise.resolve(marketOf({ priceRanges })) });
      await refusedWith('off-grid', TAKE_BUY, { book: () => bookOf({ bestBid: 4900, bestAsk: 5050 }) });
      await refusedWith('off-grid', TAKE_BUY, { market: () => Promise.reject(new Error('secret-detail')) });
      await refusedWith('off-grid', TAKE_BUY, { market: () => Promise.resolve(marketOf({ ticker: T2 })) });
      await refusedWith('malformed', { ...TAKE_BUY, price: 0 }, {});
      // The own side empty is no matter: it goes at the limit.
      expect(await priceOn(TAKE_BUY, bookOf({ bestBid: null, bestAsk: 5100 }))).toEqual([5400]);
    });

    it("refuses a price shown off the market's grid at the press, sending nothing, as its preview is unavailable off-grid: a YES buy, a YES sell and a NO buy", async () => {
      // A YES buy shown at 51.5 cents on the 1-cent grid with the ask at 51: the press would count from the ask (54 cents), but the price shown is off the grid.
      const offGrid: TicketIntent[] = [{ ...TAKE_BUY, price: 5150 }, { ...TAKE_BUY, action: 'sell', price: 4850 }, { ...TAKE_BUY, side: 'no', price: 5150 }];
      for (const intent of offGrid) {
        const s = setup({ book: () => TIGHT });
        const svc = createTicketService(s.o);
        expect(await svc.preview(intent, true)).toStrictEqual({ kind: 'unavailable', reason: 'off-grid' });
        expect(await svc.take(intent)).toStrictEqual({ kind: 'refused', reason: 'off-grid' });
        expect(s.placed).toEqual([]);
      }
    });

    it('refuses off-grid, sending nothing, when the market read times out', async () => {
      const s = setup({ book: () => TIGHT, market: () => new Promise<Market>(() => undefined) });
      const pending = createTicketService(s.o).take(TAKE_BUY);
      await flush();
      s.timers.fire(TICKET_READ_DEADLINE_MS);
      expect(await pending).toEqual({ kind: 'refused', reason: 'off-grid' });
      expect(s.placed).toEqual([]);
    });

    it('reads the book after the market, and sends nothing when the service stops during the market read', async () => {
      let book = TIGHT;
      let answer: (m: Market) => void = () => undefined;
      const s = setup({ book: () => book, market: () => new Promise<Market>((r) => (answer = r)) });
      const taking = createTicketService(s.o).take(TAKE_BUY);
      await flush();
      // The ask falls to 48 while the market is read: the limit counts from the book as it is after the read.
      book = bookOf({ bestBid: 4500, bestAsk: 4800 });
      answer(marketOf());
      await taking;
      expect(s.placed).toMatchObject([{ price: 5100 }]);
      const t = setup({ book: () => TIGHT, market: () => new Promise<Market>((r) => (answer = r)) });
      const svc = createTicketService(t.o);
      const stopping = svc.take(TAKE_BUY);
      await flush();
      svc.stop();
      answer(marketOf());
      expect(await stopping).toEqual({ kind: 'refused', reason: 'stopped' });
      expect(t.placed).toEqual([]);
    });

    it("previews the very limit the press hands the gateway, in the order side's terms, and counts the cost, the fee, the day after and the payoff at it", async () => {
      const cases: [TicketIntent, GatewayBook][] = [
        [{ ...BUY_YES, price: 5100 }, bookOf({ bestBid: 4900, bestAsk: 5300 })],
        [{ ...BUY_YES, price: 5100 }, bookOf({ bestBid: 4500, bestAsk: 4800 })],
        [{ ...BUY_YES, action: 'sell', price: 4900 }, bookOf({ bestBid: 4700, bestAsk: 5000 })],
        [{ ...BUY_YES, side: 'no', price: 5100 }, TIGHT],
        [{ ...BUY_YES, side: 'no', action: 'sell', price: 4900 }, TIGHT],
      ];
      for (const [intent, book] of cases) {
        const s = setup({ book: () => book });
        const svc = createTicketService(s.o);
        const preview = await svc.preview(intent, true);
        await svc.take(intent);
        expect(s.placed).toHaveLength(1);
        expect(preview).toMatchObject({ kind: 'ok', slippage: { kind: 'limit', price: (s.placed[0] as TicketIntent).price } });
      }
      // A YES buy shown at 30 cents is sent at 33: its figures are a resting order's at 33 cents, not at 30. A NO buy shown at 30 cents (a YES ask at 70) likewise.
      const svc = createTicketService(setup({ book: () => bookOf({ bestBid: 2900, bestAsk: 3000 }) }).o);
      const noSvc = createTicketService(setup({ book: () => bookOf({ bestBid: 7000, bestAsk: 7100 }) }).o);
      for (const [s, intent] of [[svc, { ...BUY_YES, price: 3000 }], [noSvc, { ...BUY_YES, side: 'no', price: 3000 }]] as const) {
        const take = await s.preview(intent, true);
        const atLimit = await s.preview({ ...intent, price: 3300 });
        const atShown = await s.preview(intent);
        if (take.kind !== 'ok' || atLimit.kind !== 'ok' || atShown.kind !== 'ok') throw new Error('a preview was not ok');
        expect(take).toMatchObject({ slippage: { kind: 'limit', price: 3300 }, maxCost: 330_000 });
        expect([take.maxCost, take.maxFee, take.dayCostAfter, take.payoff]).toEqual([atLimit.maxCost, atLimit.maxFee, atLimit.dayCostAfter, atLimit.payoff]);
        expect(take.maxFee).not.toBe(atShown.maxFee);
      }
      // A price shown that does not reach the best ask does not cross (the window turns Take off), though its limit would.
      expect(await createTicketService(setup({ book: () => TIGHT }).o).preview({ ...BUY_YES, price: 5000 }, true)).toMatchObject({
        kind: 'ok',
        wouldCross: false,
        slippage: { kind: 'limit', price: 5300 },
      });
    });

    it('previews nothing to fill for an empty opposite side, and unreadable for a crossed or locked book or a best opposite price off the grid, at the price shown', async () => {
      const previewOn = async (intent: TicketIntent, book: GatewayBook) => createTicketService(setup({ book: () => book }).o).preview(intent, true);
      const shown = { ...BUY_YES, price: 5100 };
      expect(await previewOn(shown, bookOf({ bestBid: 4900, bestAsk: null }))).toMatchObject({ kind: 'ok', maxCost: 510_000, slippage: { kind: 'nothing-to-fill' } });
      expect(await previewOn({ ...shown, action: 'sell', price: 4900 }, bookOf({ bestBid: null, bestAsk: 5100 }))).toMatchObject({ kind: 'ok', slippage: { kind: 'nothing-to-fill' } });
      for (const book of [bookOf({ bestBid: 5100, bestAsk: 4900 }), bookOf({ bestBid: 5000, bestAsk: 5000 }), bookOf({ bestBid: 4900, bestAsk: 5050 })]) {
        expect(await previewOn(shown, book)).toMatchObject({ kind: 'ok', maxCost: 510_000, slippage: { kind: 'unreadable' } });
      }
    });
  });
});
