import { CHART_INTERVALS, MAX_PERP_BOOK_LEVELS, MAX_PERP_HITS, barEnd, barOpen, easternMidnightAtOrBefore, type ChartInterval, type CoreToUi, type PerpBar, type UiToCore } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { FakeCore } from './fake-core';
import { FAKE_COIN_PERP as COIN, FAKE_FX_PERP as FX, FAKE_SHARE_PERP as SHARE, NO_SUCH_PERP, PERP_READ_FAILED, PERP_READ_REFUSED } from './fake-perps';

const T0 = 1_800_000_000; // Friday 2027-01-15, 08:00 UTC: the equity perp is closed
type Msg<T extends CoreToUi['type']> = Extract<CoreToUi, { type: T }>;
function made(nowSec = T0) {
  const sent: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => sent.push(m), now: () => nowSec * 1000, setTimer: () => 0, clearTimer: () => undefined });
  const ask = <T extends CoreToUi['type']>(m: UiToCore): Msg<T> => {
    sent.length = 0;
    core.receive(m);
    return sent[0] as Msg<T>;
  };
  return { core, ask };
}
const market = (ticker: string): UiToCore => ({ type: 'perp-market', id: 1, ticker });
const book = (ticker: string): UiToCore => ({ type: 'perp-book', id: 2, ticker });
const candles = (ticker: string, periodMinutes: ChartInterval, fromTs: number, toTs: number): UiToCore => ({ type: 'perp-candles', id: 3, ticker, periodMinutes, fromTs, toTs });
const bar = (startSec: number): PerpBar => ({ startMs: startSec * 1000, endMs: (startSec + 60) * 1000, price: null, bid: null, ask: null, volume: 0 });

describe("the fake core's perp fundings (decision 58)", () => {
  it("answers a perp's fundings in the range by now, oldest first, at its funding hours, its rate about its own; none for an inactive one", () => {
    const { ask } = made();
    const r = ask<'perp-funding-result'>({ type: 'perp-funding', id: 4, ticker: COIN, fromTs: T0 - 2 * 86_400, toTs: T0 + 86_400 });
    expect(r.error).toBeNull();
    // The coin pays at 00:00, 08:00 and 16:00 UTC: from 08:00 two days back (the range's start) to today's 08:00 (now).
    expect(r.fundings!.map((f) => (f.timeMs / 1000 - T0) / 3600)).toEqual([-48, -40, -32, -24, -16, -8, 0]);
    expect(r.fundings!.every((f) => Number(f.rate) >= 0.0000625 && Number(f.rate) <= 0.0001875)).toBe(true);
    expect(ask<'perp-funding-result'>({ type: 'perp-funding', id: 5, ticker: FX, fromTs: T0 - 86_400, toTs: T0 }).fundings).toEqual([]);
    expect(ask<'perp-funding-result'>({ type: 'perp-funding', id: 6, ticker: 'KXNOPERP', fromTs: T0 - 86_400, toTs: T0 })).toEqual({ type: 'perp-funding-result', id: 6, fundings: null, error: NO_SUCH_PERP });
  });
});

describe("the fake core's perp premium index (decision 58, 184a)", () => {
  it("answers each minute of the range by now, a small ratio; none for an inactive perp", () => {
    const { ask } = made();
    const r = ask<'perp-premium-result'>({ type: 'perp-premium', id: 7, ticker: COIN, fromTs: T0 - 600, toTs: T0 + 600 });
    expect(r.minutes!.map((m) => (m.timeMs / 1000 - T0) / 60)).toEqual([-10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0]);
    expect(r.minutes!.every((m) => Math.abs(Number(m.value)) <= 0.0002)).toBe(true);
    expect(ask<'perp-premium-result'>({ type: 'perp-premium', id: 8, ticker: FX, fromTs: T0 - 600, toTs: T0 }).minutes).toEqual([]);
  });
});

describe("the fake core's perp market and book", () => {
  it('answers a market with its quote from the book, both marks, the index, funding, leverage and schedule; none for a ticker it lacks', () => {
    const { ask } = made();
    const coin = ask<'perp-market-result'>(market(COIN));
    const b = ask<'perp-book-result'>(book(COIN)).book!;
    expect(coin).toMatchObject({ error: null, market: { ticker: COIN, assetClass: 'Crypto', status: 'active', bid: b.bids[0]![0], ask: b.asks[0]![0], bidSize: b.bids[0]![1], schedule: null, leverageEstimate: '5.25' } });
    const m = coin.market!;
    for (const mark of [m.settlementMark, m.liquidationMark, m.referencePrice]) expect(mark!.price).toBeGreaterThan(0);
    expect(m.leverageEstimates.map((l) => l.notionalDollars)).toEqual([1000, 10_000, 100_000, 1_000_000]);
    expect(coin.funding).toEqual({ rate: '0.000125', nextFundingTimeMs: (T0 + 8 * 3600) * 1000, markPrice: m.settlementMark!.price });
    expect(ask<'perp-market-result'>(market(SHARE)).market!.schedule).toEqual({ isOpen: false, nextCloseMs: null, nextOpenMs: (T0 + 6.5 * 3600) * 1000 });
    const fx = ask<'perp-market-result'>(market(FX));
    expect(fx.market).toMatchObject({ status: 'inactive', bid: null, ask: null, lastPrice: null, settlementMark: null, leverageEstimates: [] });
    expect(fx.funding!.rate).toBeNull();
    expect(ask(market('KXNONEPERP'))).toEqual({ type: 'perp-market-result', id: 1, market: null, funding: null, error: NO_SUCH_PERP });
  });

  it('answers a two-sided book best first, at most 20 a side; an inactive perp an empty one', () => {
    const { core, ask } = made();
    const { bids, asks } = ask<'perp-book-result'>(book(SHARE)).book!;
    expect(bids.length).toBeGreaterThan(0);
    expect(bids.map((l) => l[0])).toEqual([...bids.map((l) => l[0])].sort((x, y) => y - x));
    expect(asks.map((l) => l[0])).toEqual([...asks.map((l) => l[0])].sort((x, y) => x - y));
    expect(bids[0]![0]).toBeLessThan(asks[0]![0]);
    expect(ask<'perp-book-result'>(book(FX)).book).toEqual({ bids: [], asks: [] });
    core.perps.setBook(FX, { bids: Array.from({ length: 25 }, (_, i) => [5000 - i * 100, 100]), asks: [] });
    expect(ask<'perp-book-result'>(book(FX)).book!.bids).toHaveLength(MAX_PERP_BOOK_LEVELS);
    expect(ask<'perp-market-result'>(market(FX)).market!.bid).toBe(5000);
  });
});

describe("the fake core's perp candles", () => {
  it('answers every interval on the event bars grid, ascending, none from the future, the same bar from any read, some quiet and some with no ask', () => {
    const { ask } = made();
    let lastMinute: PerpBar | undefined;
    for (const p of CHART_INTERVALS) {
      const step = p * 60;
      const bars = ask<'perp-candles-result'>(candles(COIN, p, T0 - 200 * step, T0)).bars!;
      if (p <= 60) expect(bars).toHaveLength(200);
      bars.forEach((b, i) => {
        const open = b.startMs / 1000;
        expect([open, b.endMs / 1000]).toEqual([barOpen(open, p), barEnd(open, p)]);
        expect(open).toBeGreaterThanOrEqual(T0 - 200 * step);
        if (i > 0) expect(b.startMs).toBeGreaterThan(bars[i - 1]!.startMs);
        if (p === 1440) expect(easternMidnightAtOrBefore(b.endMs / 1000)).toBe(b.endMs / 1000);
        if (b.price === null) expect(b.volume).toBe(0);
      });
      // At T0 (08:00 UTC) every bucket below 4 hours has ended; the 4-hour one (05:00 to 09:00 UTC) and the day (from 05:00 UTC) are in
      // progress, served through 08:00: their close is the last minute's.
      expect(bars.at(-1)!.startMs).toBeLessThan(T0 * 1000);
      expect(bars.at(-1)!.endMs > T0 * 1000).toBe(p >= 240);
      if (p === 1) lastMinute = bars.at(-1);
      if (p >= 240) expect(bars.at(-1)!.price!.close).toBe(lastMinute!.price!.close);
      expect(bars.some((b) => b.price === null && b.bid !== null)).toBe(true);
      expect(bars.some((b) => b.price !== null && b.ask === null)).toBe(true);
      const later = ask<'perp-candles-result'>(candles(COIN, p, T0 - 100 * step, T0 + 50 * step)).bars!;
      expect(later).toEqual(bars.filter((b) => b.startMs >= later[0]!.startMs));
    }
  });

  it("answers the equity perp's bars only where it trades: weekday hours, no weekend days", () => {
    const { ask } = made();
    const hourly = ask<'perp-candles-result'>(candles(SHARE, 60, T0 - 7 * 86_400, T0)).bars!;
    expect(hourly).toHaveLength(5 * 7); // last Friday and Monday to Thursday, the hours from 14:00 (it opens at 14:30) to 20:00 UTC
    for (const b of hourly) expect(new Date(b.startMs).getUTCHours()).toBeGreaterThanOrEqual(14);
    const daily = ask<'perp-candles-result'>(candles(SHARE, 1440, T0 - 14 * 86_400, T0)).bars!;
    expect(daily).toHaveLength(9); // two weeks' weekdays but today, which hasn't traded yet: it opens at 14:30
    expect(ask<'perp-candles-result'>(candles(FX, 60, T0 - 86_400, T0)).bars).toEqual([]);
  });
});

describe("the fake core's bar in progress", () => {
  it("serves each interval's bucket in progress through now, its close the price now, until it ends as any read of it gives it", () => {
    const at = (sec: number, p: ChartInterval) => ask(made(sec), candles(COIN, p, T0 - 2 * p * 60, sec)).bars!.at(-1)!;
    const ask = (m: ReturnType<typeof made>, msg: UiToCore) => m.ask<'perp-candles-result'>(msg);
    const mid = T0 + 30 * 60 + 30; // 08:30:30: half a minute into the minute, the 5-minute, 15-minute and hour in progress
    const price = made(mid).ask<'perp-market-result'>(market(COIN)).market!.settlementMark!.price;
    for (const p of CHART_INTERVALS) {
      const bar = at(mid, p);
      expect([bar.startMs, bar.endMs]).toEqual([barOpen(mid, p) * 1000, barEnd(barOpen(mid, p), p) * 1000]);
      expect(bar.price!.close).toBe(price);
    }
    // The minute in progress, once it has ended, is the same bar from every read.
    const minute = barOpen(mid, 1);
    const ended = at(minute + 60, 1);
    expect(ended.startMs).toBe(minute * 1000);
    expect(ask(made(minute + 3600), candles(COIN, 1, minute, minute + 60)).bars).toEqual([ended]);
  });
});

describe("the fake core's perp search and hooks", () => {
  it("finds the perps by ticker or title in any case, active first, at most 20, in the search's reply", () => {
    const { core, ask } = made();
    const found = ask<'search-result'>({ type: 'search', id: 9, text: ' toy ', limit: 10 });
    expect(found.perps).toEqual([
      { ticker: COIN, title: '0.001 TOYCOIN', assetClass: 'Crypto', status: 'active' },
      { ticker: SHARE, title: '0.01 TOYSHARE', assetClass: 'Equities', status: 'active' },
      { ticker: FX, title: '1 TOYFX', assetClass: 'FX', status: 'inactive' },
    ]);
    expect(core.perps.search('0.01 toyshare').map((h) => h.ticker)).toEqual([SHARE]);
    expect(core.perps.search('  ')).toEqual([]);
    for (let i = 0; i < 25; i++) core.perps.setMarket(`KXTOY${i}PERP`, {});
    const many = core.perps.search('TOY');
    expect(many).toHaveLength(MAX_PERP_HITS);
    expect(many.every((h) => h.status === 'active')).toBe(true);
  });

  it('answers the list empty until a test opts in, then every perp held, active first, then by ticker, as the real core keeps it', () => {
    const { core, ask } = made();
    expect(ask<'perp-list-result'>({ type: 'perp-list', id: 4 })).toEqual({ type: 'perp-list-result', id: 4, perps: [] });
    core.perps.listed = true;
    expect(ask<'perp-list-result'>({ type: 'perp-list', id: 5 }).perps.map((h) => [h.ticker, h.status])).toEqual([[COIN, 'active'], [SHARE, 'active'], [FX, 'inactive']]);
    core.perps.setMarket(COIN, { status: 'inactive' });
    core.perps.setMarket('KXTOYAAAPERP', {});
    expect(ask<'perp-list-result'>({ type: 'perp-list', id: 6 }).perps.map((h) => h.ticker)).toEqual(['KXTOYAAAPERP', SHARE, COIN, FX]);
  });

  it("answers bars, a market's fields and funding a test set", () => {
    const { core, ask } = made();
    core.perps.setBars(COIN, 1, [bar(T0 + 120), bar(T0), bar(T0 - 60), bar(T0 + 60)]);
    expect(ask<'perp-candles-result'>(candles(COIN, 1, T0, T0 + 120)).bars).toEqual([bar(T0), bar(T0 + 60)]);
    core.perps.setMarket(SHARE, { title: '0.01 RENAMED', status: 'inactive', bid: null }, null);
    expect(ask<'perp-market-result'>(market(SHARE))).toMatchObject({ market: { title: '0.01 RENAMED', status: 'inactive', bid: null }, funding: null, error: null });
    expect(core.perps.search('renamed')).toEqual([{ ticker: SHARE, title: '0.01 RENAMED', assetClass: 'Equities', status: 'inactive' }]);
    expect(() => core.perps.setBars('KXNONEPERP', 1, [])).toThrow();
  });

  it('fails the next read of a kind once, or every read until told to stop, and counts the reads by kind and range', () => {
    const { core, ask } = made();
    core.perps.failNext('candles');
    expect(ask(candles(COIN, 5, T0 - 3000, T0))).toEqual({ type: 'perp-candles-result', id: 3, bars: null, error: PERP_READ_FAILED });
    expect(ask<'perp-candles-result'>(candles(COIN, 5, T0 - 6000, T0 - 3000)).error).toBeNull();
    expect(ask<'perp-market-result'>(market(COIN)).error).toBeNull();
    core.perps.failEvery('book', PERP_READ_REFUSED);
    expect(ask(book(COIN))).toEqual({ type: 'perp-book-result', id: 2, book: null, error: PERP_READ_REFUSED });
    expect(ask<'perp-book-result'>(book(COIN)).error).toBe(PERP_READ_REFUSED);
    core.perps.failEvery('book', null);
    expect(ask<'perp-book-result'>(book(COIN)).error).toBeNull();
    expect([core.perps.count('candles'), core.perps.count('market'), core.perps.count('book')]).toEqual([2, 1, 3]);
    expect(core.perps.count('candles', (r) => r.toTs! <= T0 - 3000)).toBe(1);
    expect(core.perps.reads[0]).toEqual({ kind: 'candles', ticker: COIN, periodMinutes: 5, fromTs: T0 - 3000, toTs: T0 });
  });
});
