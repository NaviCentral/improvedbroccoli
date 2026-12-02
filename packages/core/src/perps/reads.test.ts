/**
 * The perps gateway's reads (reads.ts; the perps phase's steps 5e-1 and 5f-1; decisions 46 and 50): a behaviour test for every rule and
 * fail-closed branch.
 * The perps REST reads, the margin account reads and the order client's list are fakes. Synthetic data only: the market numbers are
 * limits.test.ts's KXBTCPERP.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ReadAuth } from '../kalshi/client';
import type { PerpBalance, PerpExchangeStatus, PerpFeeRates, PerpFill, PerpFundingPayment, PerpPosition, PerpSubaccountBalance } from '../kalshi/margin-account';
import type { PerpBook, PerpMarket } from '../kalshi/margin-parse';
import type { KalshiMarginOrder, MarginOrdersRead } from '../kalshi/orders-margin';
import { Priority } from '../kalshi/rate-limiter';
import { dayLoss } from './limits';
import { closerReadsOf, createPerpsReads, localDayOf, MAX_PAGES, PAGE_LIMIT, type PerpsReadsOptions } from './reads';

const BTC = 'KXBTCPERP';
const ETH = 'KXETHPERP';
const ORDERS = { priority: Priority.Orders };
/** The app's numbered perps subaccount (decision 50). */
const SUB = 7;

const KEY_A = { keyId: 'KEY-a1', signer: {} } as unknown as ReadAuth;
const KEY_B = { keyId: 'KEY-b2', signer: {} } as unknown as ReadAuth;

const market = (o: Partial<PerpMarket> = {}): PerpMarket => ({
  marketId: null,
  ticker: BTC,
  title: 'BTC perp',
  status: 'active',
  assetClass: null,
  marketVersion: null,
  contractSize: 1_000_000,
  underlyingMultiplier: 1_000_000,
  tickSize: 100,
  fractionalTrading: false,
  minimumQuantity: 100,
  lastPrice: null,
  bid: null,
  bidSize: null,
  ask: null,
  askSize: null,
  settlementMark: null,
  liquidationMark: { price: 6_041_300, tsMs: null },
  referencePrice: null,
  leverageEstimate: null,
  leverageEstimates: null,
  longLeverageEstimates: null,
  shortLeverageEstimates: null,
  schedule: null,
  haltSources: [],
  volume: null,
  volume24h: null,
  openInterest: null,
  volumeNotional: null,
  volume24hNotional: null,
  openInterestNotional: null,
  ...o,
});
const BOOK: PerpBook = { bids: [{ price: 6_041_600, count: 500 }], asks: [{ price: 6_042_000, count: 300 }] };
const OPEN: PerpExchangeStatus = { exchangeActive: true, tradingActive: true };

const position = (o: Partial<PerpPosition> = {}): PerpPosition => ({
  subaccount: SUB,
  subaccountType: 'cross',
  ticker: BTC,
  position: 200,
  entryPrice: 6_000_000,
  unrealizedPnl: 0,
  marginUsed: null,
  fees: 1_000,
  roe: null,
  isPortfolio: false,
  ...o,
});

const order = (o: Partial<KalshiMarginOrder> = {}): KalshiMarginOrder => ({
  orderId: 'ORDER-7f3a9c11',
  clientOrderId: '',
  ticker: BTC,
  side: 'bid',
  price: 5_990_000,
  fillCount: 0,
  remainingCount: 100,
  lastUpdateReason: '',
  createdMs: null,
  ...o,
});
const page = (orders: KalshiMarginOrder[], cursor = '', skipped = 0): MarginOrdersRead => ({ kind: 'ok', orders, cursor, skipped });

const fill = (o: Partial<PerpFill> = {}): PerpFill => ({
  fillId: 'FILL-1',
  orderId: 'ORDER-7f3a9c11',
  ticker: BTC,
  side: 'bid',
  isTaker: true,
  count: 100,
  price: 6_000_000,
  entryPrice: 6_000_000,
  fees: 5_000,
  realizedPnl: 0,
  createdMs: 0,
  ...o,
});
const funding = (o: Partial<PerpFundingPayment> = {}): PerpFundingPayment => ({
  ticker: BTC,
  fundingMs: 0,
  amount: -2_000,
  quantity: 100,
  subaccount: SUB,
  subaccountType: 'cross',
  ...o,
});
const subBalance = (o: Partial<PerpSubaccountBalance> = {}): PerpSubaccountBalance => ({
  subaccount: SUB,
  subaccountType: 'cross',
  positionValue: 0,
  accountEquity: 50_000_000,
  maintenanceMargin: 0,
  initialMargin: 0,
  restingOrdersMargin: 0,
  availableBalance: 0,
  ...o,
});
/** The primary (0) and another numbered subaccount beside the app's, and the account-wide settled funds, none of them the app's. */
const BALANCE: PerpBalance = {
  subaccounts: [subBalance({ subaccount: 0, accountEquity: 900_000_000 }), subBalance(), subBalance({ subaccount: 8, accountEquity: 3_000_000 })],
  settledFunds: 953_000_000,
};

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
const boom = (): never => {
  throw new Error('boom');
};

/** A local day of the fakes' own: 2026-12-01 05:00 UTC to 2026-12-02 05:00 UTC (a PC five hours behind UTC). */
const DAY_START = Date.UTC(2026, 11, 1, 5);
const DAY_END = Date.UTC(2026, 11, 2, 5);
const NOW = Date.UTC(2026, 11, 1, 20);

function setup(over: Partial<PerpsReadsOptions> = {}) {
  let auth: ReadAuth | undefined = KEY_A;
  let subaccount: number | undefined = SUB;
  const sources = {
    market: vi.fn(async (_t: string, _o?: unknown): Promise<PerpMarket> => market()),
    orderbook: vi.fn(async (_t: string, _q?: unknown, _o?: unknown): Promise<PerpBook> => BOOK),
    exchangeStatus: vi.fn(async (_o?: unknown): Promise<PerpExchangeStatus> => OPEN),
    positions: vi.fn(async (_a: ReadAuth, _q?: unknown, _o?: unknown): Promise<PerpPosition[]> => [
      position(),
      position({ ticker: ETH }),
    ]),
    fillsSince: vi.fn(async (_a: ReadAuth, _m: number, _q?: unknown, _o?: unknown): Promise<PerpFill[]> => []),
    fundingPayments: vi.fn(async (_a: ReadAuth, _q: { startDate: string; endDate: string; subaccount?: number }, _o?: unknown): Promise<PerpFundingPayment[]> => []),
    feeRates: vi.fn(async (_a: ReadAuth, _o?: unknown): Promise<PerpFeeRates> => ({ maker: new Map([[BTC, '0']]), taker: new Map([[BTC, '0.0005']]) })),
    balance: vi.fn(async (_a: ReadAuth, _q?: unknown, _o?: unknown): Promise<PerpBalance> => BALANCE),
    getOrders: vi.fn(async (_q: Parameters<PerpsReadsOptions['orders']['getOrders']>[0]): Promise<MarginOrdersRead> => page([order()])),
  };
  const authFn = vi.fn(() => auth);
  const subFn = vi.fn(() => subaccount);
  const reads = createPerpsReads({
    market: { market: sources.market, orderbook: sources.orderbook },
    account: {
      positions: sources.positions,
      fillsSince: sources.fillsSince,
      fundingPayments: sources.fundingPayments,
      feeRates: sources.feeRates,
      balance: sources.balance,
      exchangeStatus: sources.exchangeStatus,
    },
    orders: { getOrders: sources.getOrders },
    auth: authFn,
    subaccount: subFn,
    now: () => NOW,
    localDay: () => ({ startMs: DAY_START, endMs: DAY_END }),
    ...over,
  } as PerpsReadsOptions);
  return {
    reads,
    sources,
    authFn,
    subFn,
    setAuth: (a: ReadAuth | undefined) => {
      auth = a;
    },
    setSub: (n: number | undefined) => {
      subaccount = n;
    },
  };
}

const ALL = (r: ReturnType<typeof setup>['reads']) =>
  [
    ['market', () => r.market(BTC)],
    ['positions', () => r.positions()],
    ['resting', () => r.resting()],
    ['takerRate', () => r.takerRate(BTC)],
    ['dayLoss', () => r.dayLoss()],
    ['settledFunds', () => r.settledFunds()],
  ] as const;

describe('every read', () => {
  it('rejects with no read key, and reads nothing signed', async () => {
    const t = setup();
    t.setAuth(undefined);
    for (const [, read] of ALL(t.reads)) await expect(read()).rejects.toThrow('perps reads: no read key');
    for (const f of [t.sources.positions, t.sources.fillsSince, t.sources.fundingPayments, t.sources.feeRates, t.sources.balance, t.sources.getOrders]) {
      expect(f).not.toHaveBeenCalled();
    }
  });

  it('asks for the key at each read, never holding one', async () => {
    const t = setup();
    await t.reads.positions();
    t.setAuth(KEY_B);
    await t.reads.positions();
    await t.reads.settledFunds();
    await t.reads.takerRate(BTC);
    await t.reads.dayLoss();
    expect(t.sources.positions.mock.calls.map((c) => c[0])).toEqual([KEY_A, KEY_B]);
    expect(t.sources.balance.mock.calls[0]![0]).toBe(KEY_B);
    expect(t.sources.feeRates.mock.calls[0]![0]).toBe(KEY_B);
    expect(t.sources.fillsSince.mock.calls[0]![0]).toBe(KEY_B);
    expect(t.sources.fundingPayments.mock.calls[0]![0]).toBe(KEY_B);
    const before = t.authFn.mock.calls.length;
    for (const [, read] of ALL(t.reads)) await read();
    expect(t.authFn.mock.calls.length - before).toBe(6);
  });

  it("passes on a source's rejection as it is, never a default", async () => {
    const err = new Error('the source failed');
    const t = setup();
    const reject = async () => {
      throw err;
    };
    for (const f of Object.values(t.sources)) f.mockImplementation(reject as never);
    for (const [, read] of ALL(t.reads)) await expect(read()).rejects.toBe(err);
  });

  it('never throws synchronously: a key look that throws, or a source that throws, is a rejected promise', async () => {
    const t = setup({ auth: boom });
    for (const [, read] of ALL(t.reads)) {
      let p: Promise<unknown> | undefined;
      expect(() => {
        p = read();
      }).not.toThrow();
      await expect(p).rejects.toThrow();
    }
    const u = setup();
    for (const f of Object.values(u.sources)) f.mockImplementation(boom as never);
    for (const [, read] of ALL(u.reads)) {
      let p: Promise<unknown> | undefined;
      expect(() => {
        p = read();
      }).not.toThrow();
      await expect(p).rejects.toThrow('boom');
    }
  });

  it('gives the order-time priority to every source call that takes options', async () => {
    const t = setup();
    for (const [, read] of ALL(t.reads)) await read();
    await t.reads.closeMarket(BTC);
    expect(t.sources.market.mock.calls[0]![1]).toEqual(ORDERS);
    expect(t.sources.orderbook.mock.calls[0]![2]).toEqual(ORDERS);
    expect(t.sources.exchangeStatus.mock.calls[0]![0]).toEqual(ORDERS);
    expect(t.sources.positions.mock.calls[0]![2]).toEqual(ORDERS);
    expect(t.sources.feeRates.mock.calls[0]![1]).toEqual(ORDERS);
    expect(t.sources.fillsSince.mock.calls[0]![3]).toEqual(ORDERS);
    expect(t.sources.fundingPayments.mock.calls[0]![2]).toEqual(ORDERS);
    expect(t.sources.balance.mock.calls[0]![2]).toEqual(ORDERS);
    expect(t.sources.market.mock.calls[1]![1]).toEqual(ORDERS);
    expect(t.sources.orderbook.mock.calls[1]![2]).toEqual(ORDERS);
  });

  it('gives each source call its own options object, never one shared with another call', async () => {
    const t = setup();
    for (let i = 0; i < 2; i++) {
      for (const [, read] of ALL(t.reads)) await read();
      await t.reads.closeMarket(BTC);
    }
    const s = t.sources;
    const given: unknown[] = [
      ...s.market.mock.calls.map((c) => c[1]),
      ...s.orderbook.mock.calls.map((c) => c[2]),
      ...s.exchangeStatus.mock.calls.map((c) => c[0]),
      ...s.positions.mock.calls.map((c) => c[2]),
      ...s.feeRates.mock.calls.map((c) => c[1]),
      ...s.fillsSince.mock.calls.map((c) => c[3]),
      ...s.fundingPayments.mock.calls.map((c) => c[2]),
      ...s.balance.mock.calls.map((c) => c[2]),
    ];
    // Two rounds: market and book 4 calls each (market and closeMarket), the exchange status 2, and the 5 signed reads 2 each.
    expect(given).toHaveLength(4 + 4 + 2 + 5 * 2);
    for (const g of given) expect(g).toEqual(ORDERS);
    expect(new Set(given).size).toBe(given.length);
  });
});

describe("the app's subaccount (decision 50)", () => {
  const SUBBED = (r: ReturnType<typeof setup>['reads']) =>
    [
      ['positions', () => r.positions()],
      ['resting', () => r.resting()],
      ['dayLoss', () => r.dayLoss()],
      ['settledFunds', () => r.settledFunds()],
    ] as const;

  it('positions, resting, dayLoss and settledFunds reject with no subaccount, and read nothing', async () => {
    for (const none of [undefined, 0, 64, -1, 1.5, Number.NaN, '7', null]) {
      const t = setup();
      t.setSub(none as never);
      for (const [name, read] of SUBBED(t.reads)) await expect(read(), `${name} ${String(none)}`).rejects.toThrow('perps reads: no subaccount');
      for (const f of [t.sources.positions, t.sources.fillsSince, t.sources.fundingPayments, t.sources.balance, t.sources.getOrders]) {
        expect(f).not.toHaveBeenCalled();
      }
    }
    const u = setup({ subaccount: boom });
    for (const [, read] of SUBBED(u.reads)) {
      let p: Promise<unknown> | undefined;
      expect(() => {
        p = read();
      }).not.toThrow();
      await expect(p).rejects.toThrow('boom');
    }
  });

  it('takes 1 and 63, the ends of the numbered subaccounts', async () => {
    for (const n of [1, 63]) {
      const t = setup();
      t.setSub(n);
      t.sources.positions.mockResolvedValueOnce([position({ subaccount: n })]);
      t.sources.balance.mockResolvedValueOnce({ subaccounts: [subBalance({ subaccount: n, accountEquity: 4_000_000 })], settledFunds: null });
      expect(await t.reads.positions()).toHaveLength(1);
      expect(await t.reads.settledFunds()).toBe(4_000_000);
    }
  });

  it('market, closeMarket and takerRate read no subaccount, and go with none', async () => {
    const t = setup();
    t.setSub(undefined);
    await t.reads.market(BTC);
    await t.reads.closeMarket(BTC);
    expect(await t.reads.takerRate(BTC)).toBe('0.0005');
    expect(t.subFn).not.toHaveBeenCalled();
  });

  it('asks for the subaccount at each read, never holding one', async () => {
    const t = setup();
    await t.reads.positions();
    t.setSub(9);
    t.sources.positions.mockResolvedValueOnce([position({ subaccount: 9 })]);
    await t.reads.positions();
    await t.reads.resting();
    await t.reads.dayLoss();
    t.sources.balance.mockResolvedValueOnce({ subaccounts: [subBalance({ subaccount: 9, accountEquity: 1_000_000 })], settledFunds: null });
    expect(await t.reads.settledFunds()).toBe(1_000_000);
    expect(t.sources.positions.mock.calls.map((c) => c[1])).toEqual([{ subaccount: SUB }, { subaccount: 9 }]);
    expect(t.sources.getOrders.mock.calls[0]![0].subaccount).toBe(9);
    expect(t.sources.fillsSince.mock.calls[0]![2]).toEqual({ subaccount: 9 });
    expect(t.sources.fundingPayments.mock.calls[0]![1].subaccount).toBe(9);
    expect(t.subFn).toHaveBeenCalledTimes(5);
  });
});

describe('market', () => {
  it('reads the market, its book (one level) and the exchange status together, into the view', async () => {
    const t = setup();
    const m = deferred<PerpMarket>();
    const b = deferred<PerpBook>();
    const s = deferred<PerpExchangeStatus>();
    t.sources.market.mockReturnValueOnce(m.promise);
    t.sources.orderbook.mockReturnValueOnce(b.promise);
    t.sources.exchangeStatus.mockReturnValueOnce(s.promise);
    const got = t.reads.market(BTC);
    await Promise.resolve();
    expect(t.sources.market).toHaveBeenCalledWith(BTC, ORDERS);
    expect(t.sources.orderbook).toHaveBeenCalledWith(BTC, { depth: 1 }, ORDERS);
    expect(t.sources.exchangeStatus).toHaveBeenCalledTimes(1);
    m.resolve(market());
    b.resolve(BOOK);
    s.resolve(OPEN);
    expect(await got).toEqual({
      ticker: BTC,
      active: true,
      tickSize: 100,
      minimumQuantity: 100,
      fractional: false,
      markPrice: 6_041_300,
      bestBid: 6_041_600,
      bestAsk: 6_042_000,
    });
  });

  it('keeps fractional trading, and reads an empty side as null', async () => {
    const t = setup();
    t.sources.market.mockResolvedValueOnce(market({ fractionalTrading: true, minimumQuantity: 1 }));
    t.sources.orderbook.mockResolvedValueOnce({ bids: [], asks: [{ price: 6_042_000, count: 1 }] });
    expect(await t.reads.market(BTC)).toMatchObject({ fractional: true, minimumQuantity: 1, bestBid: null, bestAsk: 6_042_000 });
    t.sources.orderbook.mockResolvedValueOnce({ bids: [{ price: 6_041_600, count: 1 }], asks: [] });
    expect(await t.reads.market(BTC)).toMatchObject({ bestBid: 6_041_600, bestAsk: null });
  });

  it('is active only with the status exactly active, no halt source, and the exchange taking changes and trades', async () => {
    const cases: [Partial<PerpMarket>, PerpExchangeStatus][] = [
      [{ status: 'inactive' }, OPEN],
      [{ status: 'finalized' }, OPEN],
      [{ status: 'Active' }, OPEN],
      [{ haltSources: ['corporate_action'] }, OPEN],
      [{ schedule: { isOpen: false, nextCloseMs: null, nextOpenMs: NOW + 3_600_000 } }, OPEN],
      [{}, { exchangeActive: false, tradingActive: true }],
      [{}, { exchangeActive: true, tradingActive: false }],
    ];
    for (const [m, s] of cases) {
      const t = setup();
      t.sources.market.mockResolvedValueOnce(market(m));
      t.sources.exchangeStatus.mockResolvedValueOnce(s);
      expect((await t.reads.market(BTC)).active).toBe(false);
    }
  });

  it("follows the market's schedule: a scheduled market is active only while its session is open", async () => {
    const t = setup();
    t.sources.market.mockResolvedValueOnce(market({ schedule: { isOpen: true, nextCloseMs: NOW + 3_600_000, nextOpenMs: null } }));
    expect((await t.reads.market(BTC)).active).toBe(true);
    t.sources.market.mockResolvedValueOnce(market({ schedule: { isOpen: false, nextCloseMs: null, nextOpenMs: NOW + 3_600_000 } }));
    expect((await t.reads.market(BTC)).active).toBe(false);
    t.sources.market.mockResolvedValueOnce(market({ schedule: null }));
    expect((await t.reads.market(BTC)).active).toBe(true);
  });

  it('rejects a best price with no size: a first level whose count is not a whole number of at least 1', async () => {
    for (const count of [0, 0.5, -1, undefined]) {
      for (const side of ['bids', 'asks'] as const) {
        const t = setup();
        const book = { ...BOOK, [side]: [{ price: side === 'bids' ? 6_041_600 : 6_042_000, count }] };
        t.sources.orderbook.mockResolvedValueOnce(book as PerpBook);
        await expect(t.reads.market(BTC)).rejects.toThrow('perps reads: the book could not be read');
      }
    }
  });

  it('rejects a market other than the one asked for', async () => {
    const t = setup();
    t.sources.market.mockResolvedValueOnce(market({ ticker: ETH }));
    await expect(t.reads.market(BTC)).rejects.toThrow('perps reads: the market read is of another market');
  });

  it('rejects with no minimum quantity, or no mark', async () => {
    const t = setup();
    t.sources.market.mockResolvedValueOnce(market({ minimumQuantity: null }));
    await expect(t.reads.market(BTC)).rejects.toThrow('perps reads: the market gave no minimum quantity');
    t.sources.market.mockResolvedValueOnce(market({ liquidationMark: null }));
    await expect(t.reads.market(BTC)).rejects.toThrow('perps reads: the market gave no mark');
  });

  it('rejects an answer it cannot read, and a ticker that is none', async () => {
    const each = async (prep: (t: ReturnType<typeof setup>) => void) => {
      const t = setup();
      prep(t);
      await expect(t.reads.market(BTC)).rejects.toThrow(/^perps reads: /);
    };
    await each((t) => t.sources.market.mockResolvedValueOnce(null as never));
    await each((t) => t.sources.market.mockResolvedValueOnce(market({ tickSize: 0 })));
    await each((t) => t.sources.market.mockResolvedValueOnce(market({ haltSources: undefined as never })));
    await each((t) => t.sources.market.mockResolvedValueOnce(market({ liquidationMark: { price: 1.5, tsMs: null } })));
    await each((t) => t.sources.orderbook.mockResolvedValueOnce({ bids: undefined } as never));
    await each((t) => t.sources.orderbook.mockResolvedValueOnce({ bids: [{ price: '6.04' }], asks: [] } as never));
    await each((t) => t.sources.exchangeStatus.mockResolvedValueOnce({ exchangeActive: 'true', tradingActive: true } as never));
    const t = setup();
    await expect(t.reads.market('')).rejects.toThrow('perps reads: a ticker is required');
    await expect(t.reads.market(undefined as never)).rejects.toThrow('perps reads: a ticker is required');
    expect(t.sources.market).not.toHaveBeenCalled();
  });

  it('rejects when any of its three reads rejects', async () => {
    for (const which of ['market', 'orderbook', 'exchangeStatus'] as const) {
      const t = setup();
      const err = new Error(which);
      t.sources[which].mockRejectedValueOnce(err);
      await expect(t.reads.market(BTC)).rejects.toBe(err);
    }
  });
});

describe('closeMarket', () => {
  it('reads the market and its book (one level) together, with no exchange status and no read key, into the close view', async () => {
    const t = setup();
    const m = deferred<PerpMarket>();
    const b = deferred<PerpBook>();
    t.sources.market.mockReturnValueOnce(m.promise);
    t.sources.orderbook.mockReturnValueOnce(b.promise);
    const got = t.reads.closeMarket(BTC);
    await Promise.resolve();
    expect(t.sources.market).toHaveBeenCalledWith(BTC, ORDERS);
    expect(t.sources.orderbook).toHaveBeenCalledWith(BTC, { depth: 1 }, ORDERS);
    m.resolve(market());
    b.resolve(BOOK);
    expect(await got).toEqual({ ticker: BTC, tickSize: 100, bestBid: 6_041_600, bestAsk: 6_042_000 });
    expect(t.sources.exchangeStatus).not.toHaveBeenCalled();
    expect(t.authFn).not.toHaveBeenCalled();
  });

  it('resolves with no mark, no minimum quantity, an exchange status that would reject, and no read key', async () => {
    const t = setup();
    t.setAuth(undefined);
    t.sources.exchangeStatus.mockRejectedValue(new Error('the exchange status failed'));
    t.sources.market.mockResolvedValueOnce(market({ liquidationMark: null, minimumQuantity: null }));
    expect(await t.reads.closeMarket(BTC)).toEqual({ ticker: BTC, tickSize: 100, bestBid: 6_041_600, bestAsk: 6_042_000 });
    expect(t.sources.exchangeStatus).not.toHaveBeenCalled();
  });

  it('ignores the status, the halts and the schedule, and takes a first level whatever its size', async () => {
    const t = setup();
    t.sources.market.mockResolvedValueOnce(
      market({ status: 'inactive', haltSources: ['corporate_action'], schedule: { isOpen: false, nextCloseMs: null, nextOpenMs: NOW + 3_600_000 } }),
    );
    t.sources.orderbook.mockResolvedValueOnce({ bids: [{ price: 6_041_600, count: 0 }], asks: [] });
    expect(await t.reads.closeMarket(BTC)).toEqual({ ticker: BTC, tickSize: 100, bestBid: 6_041_600, bestAsk: null });
  });

  it('rejects another market, a tick size that is not a whole number of at least 1, an unreadable book or market, and no ticker', async () => {
    const each = async (prep: (t: ReturnType<typeof setup>) => void, phrase: string) => {
      const t = setup();
      prep(t);
      await expect(t.reads.closeMarket(BTC)).rejects.toThrow(`perps reads: ${phrase}`);
    };
    await each((t) => t.sources.market.mockResolvedValueOnce(market({ ticker: ETH })), 'the market read is of another market');
    for (const tickSize of [0, 1.5, -100, '100' as never]) {
      await each((t) => t.sources.market.mockResolvedValueOnce(market({ tickSize })), 'the market could not be read');
    }
    await each((t) => t.sources.market.mockResolvedValueOnce(null as never), 'the market could not be read');
    await each((t) => t.sources.orderbook.mockResolvedValueOnce(null as never), 'the book could not be read');
    await each((t) => t.sources.orderbook.mockResolvedValueOnce({ bids: undefined, asks: [] } as never), 'the book could not be read');
    await each((t) => t.sources.orderbook.mockResolvedValueOnce({ bids: [], asks: [{ price: '6.04' }] } as never), 'the book could not be read');
    const t = setup();
    await expect(t.reads.closeMarket('')).rejects.toThrow('perps reads: a ticker is required');
    expect(t.sources.market).not.toHaveBeenCalled();
  });

  it("passes on either source's rejection as it is, and never throws synchronously", async () => {
    for (const which of ['market', 'orderbook'] as const) {
      const t = setup();
      const err = new Error(which);
      t.sources[which].mockRejectedValueOnce(err);
      await expect(t.reads.closeMarket(BTC)).rejects.toBe(err);
      const u = setup();
      u.sources[which].mockImplementation(boom as never);
      let p: Promise<unknown> | undefined;
      expect(() => {
        p = u.reads.closeMarket(BTC);
      }).not.toThrow();
      await expect(p).rejects.toThrow('boom');
    }
  });

  it("is the closes' market read: closerReadsOf gives closeMarket and the positions", async () => {
    const t = setup();
    const c = closerReadsOf(t.reads);
    expect(c.market).toBe(t.reads.closeMarket);
    expect(c.positions).toBe(t.reads.positions);
    t.sources.market.mockResolvedValueOnce(market({ liquidationMark: null }));
    expect(await c.market(BTC)).toEqual({ ticker: BTC, tickSize: 100, bestBid: 6_041_600, bestAsk: 6_042_000 });
    expect(await c.positions()).toHaveLength(2);
  });
});

describe('positions', () => {
  it("are the app's subaccount's, as given: that subaccount asked, no ticker", async () => {
    const t = setup();
    const got = await t.reads.positions();
    expect(got).toEqual([position(), position({ ticker: ETH })]);
    expect(t.sources.positions).toHaveBeenCalledWith(KEY_A, { subaccount: SUB }, ORDERS);
  });

  it("rejects an answer holding another subaccount's position: Kalshi's filter not kept", async () => {
    for (const other of [0, 8, 64]) {
      const t = setup();
      t.sources.positions.mockResolvedValueOnce([position(), position({ ticker: ETH, subaccount: other })]);
      await expect(t.reads.positions()).rejects.toThrow("perps reads: the positions read gave another subaccount's");
    }
  });

  it('rejects an answer that is not a list of positions', async () => {
    const t = setup();
    t.sources.positions.mockResolvedValueOnce(null as never);
    await expect(t.reads.positions()).rejects.toThrow('perps reads: the positions could not be read');
    t.sources.positions.mockResolvedValueOnce([null] as never);
    await expect(t.reads.positions()).rejects.toThrow('perps reads: the positions could not be read');
  });
});

describe("marketPositions (decision 50, the owner's 121a)", () => {
  it("are every subaccount's in the market, as given: that market asked, no subaccount, the read key", async () => {
    const t = setup();
    const every = [
      position(),
      position({ subaccount: 0, position: -300 }),
      position({ subaccount: 8, position: 500 }),
      position({ subaccount: 64, subaccountType: 'isolated', position: 100 }),
    ];
    t.sources.positions.mockResolvedValueOnce(every);
    expect(await t.reads.marketPositions(BTC)).toEqual(every);
    expect(t.sources.positions).toHaveBeenCalledWith(KEY_A, { ticker: BTC }, ORDERS);
  });

  it("goes with no subaccount of the app's, and never asks for one", async () => {
    const t = setup();
    t.setSub(undefined);
    t.sources.positions.mockResolvedValueOnce([position({ subaccount: 0 })]);
    expect(await t.reads.marketPositions(BTC)).toHaveLength(1);
    expect(t.subFn).not.toHaveBeenCalled();
  });

  it('rejects with no read key, and reads nothing', async () => {
    const t = setup();
    t.setAuth(undefined);
    await expect(t.reads.marketPositions(BTC)).rejects.toThrow('perps reads: no read key');
    expect(t.sources.positions).not.toHaveBeenCalled();
  });

  it("rejects an answer holding another market's position: Kalshi's filter not kept", async () => {
    const t = setup();
    t.sources.positions.mockResolvedValueOnce([position(), position({ ticker: ETH, subaccount: 0 })]);
    await expect(t.reads.marketPositions(BTC)).rejects.toThrow("perps reads: the positions read gave another market's");
  });

  it('rejects an answer that is not a list of positions', async () => {
    const t = setup();
    t.sources.positions.mockResolvedValueOnce(null as never);
    await expect(t.reads.marketPositions(BTC)).rejects.toThrow('perps reads: the positions could not be read');
    t.sources.positions.mockResolvedValueOnce([position(), null] as never);
    await expect(t.reads.marketPositions(BTC)).rejects.toThrow('perps reads: the positions could not be read');
  });
});

describe('resting', () => {
  it("reads every page, every market, in the app's subaccount, the cursor left out on the first page, into views of what rests", async () => {
    const t = setup();
    t.sources.getOrders
      .mockResolvedValueOnce(page([order(), order({ orderId: 'ORDER-0d5e6b22', remainingCount: 0, fillCount: 100 })], 'CUR-1'))
      .mockResolvedValueOnce(page([order({ orderId: 'ORDER-5c4b3a21', ticker: ETH, side: 'ask', price: 4_100_000, remainingCount: 250 })], 'CUR-2'))
      .mockResolvedValueOnce(page([], ''));
    expect(await t.reads.resting()).toEqual([
      { ticker: BTC, side: 'bid', price: 5_990_000, remaining: 100, orderId: 'ORDER-7f3a9c11' },
      { ticker: ETH, side: 'ask', price: 4_100_000, remaining: 250, orderId: 'ORDER-5c4b3a21' },
    ]);
    expect(t.sources.getOrders.mock.calls.map((c) => c[0])).toEqual([
      { status: 'resting', limit: 1000, subaccount: SUB },
      { status: 'resting', limit: 1000, subaccount: SUB, cursor: 'CUR-1' },
      { status: 'resting', limit: 1000, subaccount: SUB, cursor: 'CUR-2' },
    ]);
  });

  it('reads up to 20 pages', async () => {
    const t = setup();
    for (let i = 1; i < MAX_PAGES; i++) t.sources.getOrders.mockResolvedValueOnce(page([order({ orderId: `ORDER-${i}` })], `CUR-${i}`));
    t.sources.getOrders.mockResolvedValueOnce(page([order({ orderId: 'ORDER-last' })], ''));
    expect(await t.reads.resting()).toHaveLength(20);
    expect(t.sources.getOrders).toHaveBeenCalledTimes(20);
  });

  it('rejects a cursor still given after 20 pages', async () => {
    const t = setup();
    for (let i = 1; i <= MAX_PAGES + 1; i++) t.sources.getOrders.mockResolvedValueOnce(page([], `CUR-${i}`));
    await expect(t.reads.resting()).rejects.toThrow('perps reads: the resting orders had more pages than a read takes');
    expect(t.sources.getOrders).toHaveBeenCalledTimes(20);
  });

  it('rejects a cursor that repeats', async () => {
    const t = setup();
    t.sources.getOrders.mockResolvedValueOnce(page([order()], 'CUR-1')).mockResolvedValueOnce(page([], 'CUR-1'));
    await expect(t.reads.resting()).rejects.toThrow('perps reads: a cursor of the resting orders repeated');
  });

  it('rejects a failed read, even after good pages', async () => {
    const t = setup();
    t.sources.getOrders.mockResolvedValueOnce(page([order()], 'CUR-1')).mockResolvedValueOnce({ kind: 'failed', code: 'unreadable' });
    await expect(t.reads.resting()).rejects.toThrow('perps reads: a read of the resting orders failed');
  });

  it("rejects a full page with no cursor: it can't prove the list ended", async () => {
    const full = Array.from({ length: PAGE_LIMIT }, (_, i) => order({ orderId: `ORDER-${i}` }));
    const t = setup();
    t.sources.getOrders.mockResolvedValueOnce(page(full, ''));
    await expect(t.reads.resting()).rejects.toThrow('perps reads: a full page of the resting orders gave no cursor');
    const u = setup();
    u.sources.getOrders.mockResolvedValueOnce(page(full, 'CUR-1')).mockResolvedValueOnce(page(full.slice(1), ''));
    expect(await u.reads.resting()).toHaveLength(2 * PAGE_LIMIT - 1);
  });

  it('rejects a page with an order it could not read: a missing order could undercount the caps', async () => {
    const t = setup();
    t.sources.getOrders.mockResolvedValueOnce(page([order()], '', 1));
    await expect(t.reads.resting()).rejects.toThrow('perps reads: a page of the resting orders had an order it could not read');
  });

  it("rejects an answer that isn't a page, or an order it can't read", async () => {
    const answers: unknown[] = [
      null,
      { kind: 'ok', orders: null, cursor: '', skipped: 0 },
      { kind: 'ok', orders: [], cursor: null, skipped: 0 },
      { kind: 'ok', orders: [], cursor: '' },
      { kind: 'what' },
      page([null as never]),
      page([order({ remainingCount: -1 })]),
      page([order({ side: 'yes' as never })]),
      page([order({ price: 1.5 })]),
      page([order({ ticker: '' })]),
    ];
    for (const a of answers) {
      const t = setup();
      t.sources.getOrders.mockResolvedValueOnce(a as MarginOrdersRead);
      await expect(t.reads.resting()).rejects.toThrow(/^perps reads: /);
    }
  });
});

describe('takerRate', () => {
  it("is the taker map's entry for the ticker, as exact decimal text, or undefined when Kalshi gave none", async () => {
    const t = setup();
    expect(await t.reads.takerRate(BTC)).toBe('0.0005');
    expect(await t.reads.takerRate(ETH)).toBeUndefined();
    expect(t.sources.feeRates).toHaveBeenCalledWith(KEY_A, ORDERS);
  });

  it('rejects rates it cannot read', async () => {
    const answers: unknown[] = [
      null,
      { maker: new Map(), taker: { [BTC]: '0.0005' } },
      { maker: new Map(), taker: new Map([[BTC, 0.0005]]) },
      { maker: new Map(), taker: new Map([[BTC, 'five']]) },
    ];
    for (const a of answers) {
      const t = setup();
      t.sources.feeRates.mockResolvedValueOnce(a as PerpFeeRates);
      await expect(t.reads.takerRate(BTC)).rejects.toThrow('perps reads: the fee rates could not be read');
    }
    await expect(setup().reads.takerRate('')).rejects.toThrow('perps reads: a ticker is required');
  });
});

describe('dayLoss', () => {
  it("reads the app's subaccount's fills from a minute before the local day, in Unix seconds, and its funding of every UTC date the day touches", async () => {
    const t = setup();
    const fills = [
      fill({ fillId: 'F-1', createdMs: DAY_START - 30_000, realizedPnl: -9_000_000 }),
      fill({ fillId: 'F-2', createdMs: DAY_START, realizedPnl: -1_000_000, fees: 5_000 }),
      fill({ fillId: 'F-3', createdMs: NOW, realizedPnl: 400_000, fees: 7_000 }),
    ];
    const pays = [funding({ fundingMs: DAY_START + 3_600_000, amount: -2_000 }), funding({ fundingMs: DAY_END, amount: -8_000_000 })];
    t.sources.fillsSince.mockResolvedValueOnce(fills);
    t.sources.fundingPayments.mockResolvedValueOnce(pays);
    const got = await t.reads.dayLoss();
    expect(t.sources.fillsSince).toHaveBeenCalledWith(KEY_A, Math.floor((DAY_START - 60_000) / 1000), { subaccount: SUB }, ORDERS);
    expect(t.sources.fundingPayments).toHaveBeenCalledWith(KEY_A, { startDate: '2026-12-01', endDate: '2026-12-02', subaccount: SUB }, ORDERS);
    expect(got).toBe(dayLoss(fills, pays, DAY_START, DAY_END));
    // F-2 and F-3 are the day's (1,005,000 and -393,000), and the first funding (2,000 paid).
    expect(got).toBe(1_005_000 - 393_000 + 2_000);
  });

  it('asks one UTC date for a local day that is one UTC day', async () => {
    const start = Date.UTC(2026, 11, 1);
    const t = setup({ now: () => start + 1_000, localDay: () => ({ startMs: start, endMs: start + 86_400_000 }) });
    await t.reads.dayLoss();
    expect(t.sources.fundingPayments.mock.calls[0]![1]).toEqual({ startDate: '2026-12-01', endDate: '2026-12-01', subaccount: SUB });
    expect(t.sources.fillsSince.mock.calls[0]![1]).toBe(start / 1000 - 60);
  });

  it('takes the local day holding now', async () => {
    const localDay = vi.fn(() => ({ startMs: DAY_START, endMs: DAY_END }));
    const t = setup({ localDay });
    await t.reads.dayLoss();
    expect(localDay).toHaveBeenCalledWith(NOW);
  });

  it('by default, the day is local midnight to the next local midnight', () => {
    const at = new Date(2026, 11, 1, 15, 30).getTime();
    expect(localDayOf(at)).toEqual({ startMs: new Date(2026, 11, 1).getTime(), endMs: new Date(2026, 11, 2).getTime() });
    const t = setup({ now: () => at, localDay: undefined });
    return t.reads.dayLoss().then(() => {
      expect(t.sources.fillsSince.mock.calls[0]![1]).toBe(Math.floor((new Date(2026, 11, 1).getTime() - 60_000) / 1000));
    });
  });

  it('rejects a day that does not hold now, or one it cannot read, and fills or funding it cannot read', async () => {
    const days: unknown[] = [{ startMs: NOW + 1, endMs: NOW + 86_400_000 }, { startMs: DAY_START, endMs: NOW }, null, { startMs: 'x', endMs: DAY_END }];
    for (const d of days) await expect(setup({ localDay: () => d as never }).reads.dayLoss()).rejects.toThrow('perps reads: the day could not be read');
    await expect(setup({ now: () => Number.NaN }).reads.dayLoss()).rejects.toThrow('perps reads: the time could not be read');
    const t = setup();
    t.sources.fillsSince.mockResolvedValueOnce(null as never);
    await expect(t.reads.dayLoss()).rejects.toThrow('perps reads: the fills could not be read');
    t.sources.fundingPayments.mockResolvedValueOnce(null as never);
    await expect(t.reads.dayLoss()).rejects.toThrow('perps reads: the funding payments could not be read');
  });

  it("takes a funding payment that names no subaccount, and rejects one that names another: Kalshi's filter not kept", async () => {
    const t = setup();
    const pays = [funding({ fundingMs: NOW, amount: -3_000, subaccount: null })];
    t.sources.fundingPayments.mockResolvedValueOnce(pays);
    expect(await t.reads.dayLoss()).toBe(3_000);
    for (const other of [0, 8, 64]) {
      t.sources.fundingPayments.mockResolvedValueOnce([funding({ fundingMs: NOW }), funding({ fundingMs: NOW, subaccount: other })]);
      await expect(t.reads.dayLoss()).rejects.toThrow("perps reads: the funding payments read gave another subaccount's");
    }
  });

  it("rejects a day's loss that is not a safe integer", async () => {
    const t = setup();
    const huge = [fill({ fillId: 'F-1', createdMs: NOW, realizedPnl: -Number.MAX_SAFE_INTEGER }), fill({ fillId: 'F-2', createdMs: NOW, realizedPnl: -Number.MAX_SAFE_INTEGER })];
    expect(Number.isSafeInteger(dayLoss(huge, [], DAY_START, DAY_END))).toBe(false);
    t.sources.fillsSince.mockResolvedValueOnce(huge);
    await expect(t.reads.dayLoss()).rejects.toThrow('perps reads: the day loss is out of range');
  });
});

describe('settledFunds', () => {
  it("is the app's subaccount's account equity from the balance list, never another's or the account-wide settled funds", async () => {
    const t = setup();
    expect(await t.reads.settledFunds()).toBe(50_000_000);
    expect(t.sources.balance).toHaveBeenCalledWith(KEY_A, {}, ORDERS);
    // The account-wide settled funds left out (a key restricted to a subaccount) change nothing.
    t.sources.balance.mockResolvedValueOnce({ ...BALANCE, settledFunds: null });
    expect(await t.reads.settledFunds()).toBe(50_000_000);
    // Negative equity passes through as it is: the cap reads it.
    t.sources.balance.mockResolvedValueOnce({ subaccounts: [subBalance({ accountEquity: -250_000, positionValue: 9_000_000, availableBalance: 70_000_000 })], settledFunds: 1 });
    expect(await t.reads.settledFunds()).toBe(-250_000);
  });

  it('rejects a list with no entry for the subaccount: a missing one is never zero', async () => {
    for (const subaccounts of [[], [subBalance({ subaccount: 0 }), subBalance({ subaccount: 8 })]]) {
      const t = setup();
      t.sources.balance.mockResolvedValueOnce({ subaccounts, settledFunds: 0 });
      await expect(t.reads.settledFunds()).rejects.toThrow('perps reads: the balance gave no entry for the subaccount');
    }
  });

  it('rejects a list giving the subaccount twice', async () => {
    const t = setup();
    t.sources.balance.mockResolvedValueOnce({ subaccounts: [subBalance(), subBalance({ accountEquity: 1 })], settledFunds: 0 });
    await expect(t.reads.settledFunds()).rejects.toThrow('perps reads: the balance gave the subaccount twice');
  });

  it('rejects a balance it cannot read', async () => {
    const bad: unknown[] = [
      null,
      { settledFunds: 50_000_000 },
      { subaccounts: null, settledFunds: 50_000_000 },
      { subaccounts: [subBalance(), null], settledFunds: 0 },
      { subaccounts: [subBalance({ accountEquity: 1.5 })], settledFunds: 0 },
      { subaccounts: [subBalance({ accountEquity: '50' as never })], settledFunds: 0 },
      { subaccounts: [subBalance({ accountEquity: null as never })], settledFunds: 0 },
    ];
    for (const a of bad) {
      const t = setup();
      t.sources.balance.mockResolvedValueOnce(a as PerpBalance);
      await expect(t.reads.settledFunds()).rejects.toThrow('perps reads: the balance could not be read');
    }
  });
});
