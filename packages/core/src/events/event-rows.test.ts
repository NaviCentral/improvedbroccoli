import type { ExpectedValueView, KellyView, LiveBook, SideValues, ValueFigure } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { fairProbabilities, type FairMethod } from '../pricing/fair';
import type { LiveFeeUpdate } from '../pricing/fees';
import type { LiveMarketInfo } from '../live/hub';
import { readEventView, readPastResults, type EventViewReads, type PastResults } from '../pricing/reads';
import { thresholdView } from '../pricing/threshold';
import { buildEventParts, buildEventView, DEFAULT_VALUE_SETTINGS, FLOW_WINDOW_MS, FlowWindow, flowWindowSec, NO_KEY_ACCOUNT, tradeTimeMs, weightOfMoney, type ViewInput } from './event-rows';
import { depsOf, E1, EVENT, fakeClient, infoWithMarks, liveBook, RESOLUTIONS, SERIES, tickerOf } from './fixtures';
import { NO_LIVE, type HeldLive } from './live-pricing';

// SYNTHETIC data only.

const T0 = 1_800_000_000_000;

// The two pricing entry points `buildEventView` calls for probabilities pass straight through to the real ones, so every test runs
// the real core; the tests of the throwing path swap in one call that throws (the core only throws on a programming error, so no
// input of the view can make it).
vi.mock('../pricing/fair', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pricing/fair')>();
  return { ...actual, fairProbabilities: vi.fn(actual.fairProbabilities) };
});
vi.mock('../pricing/threshold', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pricing/threshold')>();
  return { ...actual, thresholdView: vi.fn(actual.thresholdView) };
});

describe('net taker flow', () => {
  it('dates a trade by its milliseconds, else its seconds, else its arrival, and never after its arrival', () => {
    expect(tradeTimeMs({ tsMs: T0 - 1500, ts: 1 }, T0)).toBe(T0 - 1500);
    expect(tradeTimeMs({ tsMs: null, ts: T0 / 1000 - 2 }, T0)).toBe(T0 - 2000);
    expect(tradeTimeMs({ tsMs: null, ts: null }, T0)).toBe(T0);
    expect(tradeTimeMs({ tsMs: T0 + 60_000, ts: null }, T0)).toBe(T0);
  });

  it('adds YES takers, takes away NO takers, and ignores a trade with no taker side', () => {
    const f = new FlowWindow();
    f.add({ count: 300, takerSide: 'yes', ts: null, tsMs: T0 }, T0);
    f.add({ count: 120, takerSide: 'no', ts: null, tsMs: T0 }, T0);
    f.add({ count: 999, takerSide: null, ts: null, tsMs: T0 }, T0);
    expect(f.net(T0)).toBe(180);
  });

  it('keeps a trade for 15 minutes by its own time: one exactly 15 minutes old has left', () => {
    const f = new FlowWindow();
    f.add({ count: 100, takerSide: 'yes', ts: null, tsMs: T0 - FLOW_WINDOW_MS + 1 }, T0);
    f.add({ count: 10, takerSide: 'no', ts: null, tsMs: T0 - FLOW_WINDOW_MS }, T0);
    expect(f.net(T0)).toBe(100);
    expect(f.net(T0 + 1)).toBe(0);
  });

  it('starts again when cleared, so only the trades after it count', () => {
    const f = new FlowWindow();
    f.add({ count: 300, takerSide: 'yes', ts: null, tsMs: T0 }, T0);
    f.clear();
    f.add({ count: 100, takerSide: 'no', ts: null, tsMs: T0 }, T0);
    expect(f.net(T0)).toBe(-100);
  });

  it('says how long the window covers: the time since it started, up to 900 s', () => {
    expect(flowWindowSec(T0, T0)).toBe(0);
    expect(flowWindowSec(T0, T0 + 61_999)).toBe(61);
    expect(flowWindowSec(T0, T0 + 900_000)).toBe(900);
    expect(flowWindowSec(T0, T0 + 3_600_000)).toBe(900);
  });
});

describe('weight of money', () => {
  it('reads the best 5 levels each side', () => {
    const bids = [1000, 1100, 1200, 1300, 1400, 1500].map((price) => ({ price, qty: price === 1000 ? 9999 : 100 }));
    const asks = [2000, 2100].map((price) => ({ price, qty: 100 }));
    expect(weightOfMoney({ live: true, bids, asks })).toBeCloseTo(500 / 700, 12);
  });

  it('takes the asks side lowest first, whatever order the levels come in, and cuts it at 5', () => {
    const bids = [{ price: 1000, qty: 100 }];
    // Seven asks given out of order: the best five are 2000 to 2400, 10 contracts each; 2500 and 2600 hold a lot but are the worst.
    const prices = [2600, 2100, 2500, 2000, 2400, 2200, 2300];
    const asks = prices.map((price) => ({ price, qty: price >= 2500 ? 9999 : 10 }));
    expect(weightOfMoney({ live: true, bids, asks })).toBeCloseTo(100 / 150, 12);
    expect(weightOfMoney({ live: true, bids, asks: [...asks].reverse() })).toBeCloseTo(100 / 150, 12);
  });

  it('is 0 when the bids side is empty and the asks are not', () => {
    expect(weightOfMoney({ live: true, bids: [], asks: [{ price: 2000, qty: 100 }] })).toBe(0);
  });

  it('is null without a live book, or with both sides empty', () => {
    expect(weightOfMoney({ live: false, bids: [{ price: 1000, qty: 100 }], asks: [] })).toBeNull();
    expect(weightOfMoney({ live: true, bids: [], asks: [] })).toBeNull();
    expect(weightOfMoney({ live: true, bids: [{ price: 1000, qty: 100 }], asks: [] })).toBe(1);
  });
});

describe('the view', () => {
  /** A proven E1 event: the fresh reads and the past results, and a live book on every market (asks at 15¢, bids at 10¢). */
  async function world(over: { markets?: typeof E1; event?: Record<string, unknown> } = {}) {
    const c = fakeClient();
    if (over.markets) c.state.markets = over.markets;
    if (over.event) c.state.event = over.event;
    const deps = depsOf(c.client);
    const reads: EventViewReads = await readEventView(deps, EVENT);
    const past: PastResults = (await readPastResults(deps, SERIES)).value;
    const tickers = (over.markets ?? E1).map(([k]) => tickerOf(k));
    const held = new Map<string, HeldLive>(tickers.map((t) => [t, { ...NO_LIVE, book: liveBook([[1000, 1000]], [[1500, 1000]]) }]));
    const input = (more: Partial<ViewInput> = {}): ViewInput => ({
      eventTicker: EVENT,
      state: 'ready',
      reads,
      held,
      infos: new Map(),
      flows: new Map(),
      flowWindowSec: 0,
      feeUpdates: [],
      resolutions: RESOLUTIONS,
      pastResults: past,
      createdTickers: [],
      sessionChanged: false,
      method: 'power',
      owner: { state: 'ready', method: 'power', values: new Map() },
      valueSettings: DEFAULT_VALUE_SETTINGS,
      settingsRead: true,
      account: NO_KEY_ACCOUNT,
      now: Math.floor(Date.now() / 1000),
      ...more,
    });
    return { reads, held, tickers, input };
  }

  const book = (w: { held: Map<string, HeldLive> }, ticker: string, b: LiveBook | null) => w.held.set(ticker, { ...NO_LIVE, book: b });

  it('lists the rows in the read order, labelled by the outcome name', async () => {
    const w = await world();
    const v = buildEventView(w.input());
    expect(v.markets.map((m) => m.ticker)).toEqual(w.tickers);
    expect(v.markets.map((m) => m.label)).toEqual(E1.map(([, m]) => m.yes_sub_title));
    expect(v).toMatchObject({ title: 'Synthetic high', subTitle: 'On Nov 12', seriesTicker: SERIES, mutuallyExclusive: true, state: 'ready' });
    expect(v.markets[0]).toMatchObject({ yesBid: 1000, yesBidQty: 1000, yesAsk: 1500, yesAskQty: 1000, book: 'live', payout: 'one-dollar', weightOfMoney: 0.5 });
  });

  it('flags arbitrage on a proven event with live books, both sides after fees', async () => {
    const w = await world();
    const v = buildEventView(w.input());
    expect(v.coverage).toEqual({ kind: 'proven' });
    // Each YES at 15¢ costs 150000 plus its fee bound ⌈7 × 100 × 1500 × 8500 / 10⁶⌉ + 100 + 10000 = 19025 money units.
    expect(v.arbitrage).toEqual({
      kind: 'value',
      quantity: 100,
      yes: { kind: 'value', cost: 5 * 169_025, payout: 1_000_000, profit: 1_000_000 - 5 * 169_025, flagged: true },
      no: { kind: 'value', cost: 5 * 916_400, payout: 4_000_000, profit: 4_000_000 - 5 * 916_400, flagged: false },
    });
  });

  it('sums the best bids and asks, exactly, and shows no sum while any market lacks that side', async () => {
    const w = await world();
    expect(buildEventView(w.input())).toMatchObject({ bidSum: 5000, askSum: 7500 });
    book(w, tickerOf('C'), liveBook([], [[1500, 1000]]));
    expect(buildEventView(w.input())).toMatchObject({ bidSum: null, askSum: 7500 });
    book(w, tickerOf('C'), liveBook([[1000, 1000]], [[1500, 1000]], { reliable: false }));
    expect(buildEventView(w.input())).toMatchObject({ bidSum: null, askSum: null });
  });

  it('shows no sum when the read skipped a market, or a created market is not listed yet, and one once it is', async () => {
    const w = await world();
    if (w.reads.event.kind !== 'read') throw new Error('unreachable');
    const skipped: EventViewReads = { ...w.reads, event: { ...w.reads.event, value: { ...w.reads.event.value, skipped: 1 } } };
    expect(buildEventView(w.input({ reads: skipped }))).toMatchObject({ bidSum: null, askSum: null });
    expect(buildEventView(w.input({ createdTickers: [tickerOf('Z')] }))).toMatchObject({ bidSum: null, askSum: null });
    expect(buildEventView(w.input({ createdTickers: [tickerOf('C')] }))).toMatchObject({ bidSum: 5000, askSum: 7500 }); // listed
  });

  it('withholds the arbitrage flag unless the event is proven', async () => {
    const w = await world();
    for (const more of [{ sessionChanged: true }, { createdTickers: [tickerOf('Z')] }, { pastResults: null }]) {
      const v = buildEventView(w.input(more));
      expect(v.coverage.kind).toBe('not-proven');
      expect(v.arbitrage).toEqual({ kind: 'withheld', reason: 'not-proven' });
    }
  });

  it('withholds it for a market that fails the $1 test, and says how that market pays', async () => {
    const markets = E1.map(([k, m]): (typeof E1)[number] => [k, k === 'C' ? { ...m, notional_value_dollars: '0.5000' } : m]);
    const w = await world({ markets });
    const v = buildEventView(w.input());
    expect(v.markets[2]?.payout).toBe('fraction');
    expect(v.coverage).toEqual({ kind: 'not-proven', reason: 'market-not-one-dollar' });
    expect(v.arbitrage.kind).toBe('withheld');
  });

  it("reads the hub's unreadable marks: a marked strike makes the market unknown and withholds the flag", async () => {
    const w = await world();
    const v = buildEventView(w.input({ infos: new Map([[tickerOf('B'), infoWithMarks(['floor_strike'])]]) }));
    expect(v.markets[1]?.payout).toBe('unknown');
    expect(v.arbitrage.kind).toBe('withheld');
  });

  it('applies a live fee update: a flat fee withholds the flag, and nothing else', async () => {
    const w = await world();
    const update: LiveFeeUpdate = { eventTicker: EVENT, feeTypeOverride: 'flat', feeMultiplierOverride: '1', receivedAt: Math.floor(Date.now() / 1000) };
    const v = buildEventView(w.input({ feeUpdates: [update] }));
    expect(v.coverage).toEqual({ kind: 'proven' });
    expect(v.arbitrage).toEqual({ kind: 'withheld', reason: 'fee-type-not-supported' });
  });

  it('withholds it when a book is not live', async () => {
    const w = await world();
    book(w, tickerOf('E'), liveBook([[1000, 1000]], [[1500, 1000]], { reliable: false }));
    const v = buildEventView(w.input());
    expect(v.markets[4]).toMatchObject({ book: 'unreliable', yesBid: null, yesAsk: null, weightOfMoney: null });
    expect(v.arbitrage).toEqual({ kind: 'withheld', reason: 'price-unusable' });
  });

  it('shows no side for the empty-side placeholders: a $0 bid and a $1 ask are no price, quantity and all', async () => {
    const w = await world();
    book(w, tickerOf('E'), liveBook([[0, 1000]], [[10000, 1000]]));
    book(w, tickerOf('D'), liveBook([[0, 1000]], [[1500, 1000]]));
    const v = buildEventView(w.input());
    expect(v.markets[4]).toMatchObject({ yesBid: null, yesBidQty: null, yesAsk: null, yesAskQty: null });
    expect(v.markets[3]).toMatchObject({ yesBid: null, yesBidQty: null, yesAsk: 1500, yesAskQty: 1000 });
  });

  it('shows nothing proven or priced before the first read', () => {
    const v = buildEventView({
      eventTicker: EVENT,
      state: 'failed',
      reads: null,
      held: new Map(),
      infos: new Map(),
      flows: new Map(),
      flowWindowSec: 3,
      feeUpdates: [],
      resolutions: RESOLUTIONS,
      pastResults: null,
      createdTickers: [],
      sessionChanged: false,
      method: 'power',
      owner: { state: 'ready', method: 'power', values: new Map() },
      valueSettings: DEFAULT_VALUE_SETTINGS,
      settingsRead: true,
      account: NO_KEY_ACCOUNT,
      now: 0,
    });
    expect(v).toMatchObject({ state: 'failed', markets: [], readAt: null, bidSum: null, askSum: null, flowWindowSec: 3 });
    expect(v.coverage).toEqual({ kind: 'not-proven', reason: 'no-fresh-event-read' });
    expect(v.arbitrage).toEqual({ kind: 'withheld', reason: 'no-fresh-event-read' });
    expect(v.probability).toEqual({ kind: 'none', reason: 'no-fresh-event-read' });
    expect(v.distribution).toEqual({ kind: 'none', reason: 'no-fresh-event-read' });
  });

  it('prices a market only when the feed and the read both say active; the grid shows the live status', async () => {
    const w = await world();
    const t = tickerOf('C');
    const status = (s: string): HeldLive => ({ ...NO_LIVE, book: liveBook([[1000, 1000]], [[1500, 1000]]), status: { status: s, result: null } });
    w.held.set(t, status('active'));
    expect(buildEventView(w.input()).arbitrage.kind).toBe('value');
    w.held.set(t, status('inactive'));
    const v = buildEventView(w.input());
    expect(v.markets[2]).toMatchObject({ status: 'inactive', yesBid: 1000 }); // what the grid shows
    expect(v.arbitrage).toEqual({ kind: 'withheld', reason: 'price-unusable' });
    expect(v).toMatchObject({ bidSum: null, askSum: null });
  });

  /** A book whose mid is `mid` (a 2¢ spread), in price units. */
  const around = (mid: number) => liveBook([[mid - 100, 1000]], [[mid + 100, 1000]]);
  const above = (key: string, bound: number): (typeof E1)[number] => [key, { strike_type: 'greater', floor_strike: bound, cap_strike: null, yes_sub_title: `Above ${bound}` }];

  describe("the payoff preview's inputs", () => {
    const ladder = async () => {
      const w = await world({ markets: [above('A', 70), above('B', 80), above('C', 90), above('D', 100)], event: { mutually_exclusive: false } });
      [8050, 5550, 6050, 2050].forEach((mid, i) => book(w, w.tickers[i]!, liveBook([[mid - 100, 100_000]], [[mid + 100, 100_000]])));
      return w;
    };

    it('has no payoff context without a fresh event read', async () => {
      const w = await world();
      const none = buildEventParts(w.input({ reads: null }));
      expect(none.payoff).toBeNull();
      expect(none.view.markets).toEqual([]);
    });

    it('holds every market by ticker with its merged strikes, state, book and close time, and the read order', async () => {
      const w = await world();
      const { payoff } = buildEventParts(w.input({ infos: new Map([[w.tickers[1]!, { ...infoWithMarks(['floor_strike']), closeTs: 4242 }]]) }));
      expect(payoff).not.toBeNull();
      expect(payoff!.order).toEqual(w.tickers);
      expect([...payoff!.markets.keys()]).toEqual(w.tickers);
      const b = payoff!.markets.get(w.tickers[1]!)!;
      expect(b.unreadable).toEqual(['floor_strike']);
      expect(b.closeTs).toBe(4242);
      expect(b.status).toBe('active');
      expect(b.book).toMatchObject({ live: true, bids: [{ price: 1000, qty: 1000 }], asks: [{ price: 1500, qty: 1000 }] });
      expect(payoff).toMatchObject({ eventTicker: EVENT, mutuallyExclusive: true, now: expect.any(Number) });
      expect(payoff!.fee.kind).toBe('value');
    });

    it("gives a proven bracket event its fair probabilities and no distribution", async () => {
      const w = await world();
      const { payoff } = buildEventParts(w.input());
      expect(payoff!.proof.kind).toBe('proven');
      expect(payoff!.fair?.kind).toBe('value');
      expect(payoff!.distribution).toBeNull();
    });

    it('gives a threshold ladder its distribution and no fair probabilities', async () => {
      const w = await ladder();
      const { payoff } = buildEventParts(w.input());
      expect(payoff!.fair).toBeNull();
      expect(payoff!.distribution?.kind).toBe('value');
    });

    it("prefers the live info's tick bands, and falls back to the read's", async () => {
      const w = await world();
      const t = w.tickers[0]!;
      const fromRead = buildEventParts(w.input()).payoff!.markets.get(t)!.priceBands;
      expect(fromRead).not.toBeNull();
      const live = [{ start: 0, end: 10000, step: 7 }];
      const { payoff } = buildEventParts(w.input({ infos: new Map([[t, { ...infoWithMarks([]), priceRanges: live }]]) }));
      expect(payoff!.markets.get(t)!.priceBands).toEqual(live);
      expect(payoff!.markets.get(w.tickers[1]!)!.priceBands).toEqual(fromRead);
    });

    it('has no tick bands for a market while a live message marks them unreadable, even when the hub holds some, and keeps the others', async () => {
      const w = await world();
      const [a, b, c] = w.tickers as [string, string, string];
      const live = [{ start: 0, end: 10000, step: 7 }];
      const fromRead = buildEventParts(w.input()).payoff!.markets.get(a)!.priceBands;
      expect(fromRead).not.toBeNull();
      const infos = new Map([
        [a, { ...infoWithMarks(['price_ranges']), priceRanges: live }],
        [b, infoWithMarks(['price_ranges'])],
        [c, { ...infoWithMarks(['floor_strike']), priceRanges: live }],
      ]);
      const { payoff } = buildEventParts(w.input({ infos }));
      expect(payoff!.markets.get(a)!.priceBands).toBeNull();
      expect(payoff!.markets.get(b)!.priceBands).toBeNull();
      expect(payoff!.markets.get(c)!.priceBands).toEqual(live); // another mark doesn't unmake the bands
      expect(payoff!.markets.get(w.tickers[3]!)!.priceBands).toEqual(fromRead);
    });

    it('has no tick bands on a threshold ladder while the feed has reconnected since the read, and keeps them otherwise', async () => {
      const l = await ladder();
      const kept = buildEventParts(l.input({ sessionChanged: false })).payoff!;
      for (const t of l.tickers) expect(kept.markets.get(t)!.priceBands).not.toBeNull();
      const gap = buildEventParts(l.input({ sessionChanged: true })).payoff!;
      expect(gap.distribution?.kind).toBe('value'); // it is a threshold event
      for (const t of l.tickers) expect(gap.markets.get(t)!.priceBands).toBeNull();
    });

    it("keeps a bracket event's tick bands after a feed reconnect, since its proof is voided then anyway", async () => {
      const w = await world();
      const { payoff } = buildEventParts(w.input({ sessionChanged: true }));
      expect(payoff!.proof.kind).not.toBe('proven');
      for (const t of w.tickers) expect(payoff!.markets.get(t)!.priceBands).not.toBeNull();
    });

    it('picks up live tick bands again once the unreadable mark is cleared', async () => {
      const w = await world();
      const t = w.tickers[0]!;
      const live = [{ start: 0, end: 10000, step: 7 }];
      const marked = buildEventParts(w.input({ infos: new Map([[t, { ...infoWithMarks(['price_ranges']), priceRanges: live }]]) })).payoff!;
      expect(marked.markets.get(t)!.priceBands).toBeNull();
      const cleared = buildEventParts(w.input({ infos: new Map([[t, { ...infoWithMarks([]), priceRanges: live }]]) })).payoff!;
      expect(cleared.markets.get(t)!.priceBands).toEqual(live);
    });

    it("labels each market with its yesSubTitle, as the grid row does", async () => {
      const w = await world();
      const { view, payoff } = buildEventParts(w.input());
      expect(w.tickers.map((t) => payoff!.markets.get(t)!.label)).toEqual(E1.map(([, m]) => m.yes_sub_title));
      expect(w.tickers.map((t) => payoff!.markets.get(t)!.label)).toEqual(view.markets.map((m) => m.label));
    });

    it("takes a market's close time from the live info, else the read's", async () => {
      const w = await world();
      if (w.reads.event.kind !== 'read') throw new Error('unreachable');
      const [a, b, c] = w.tickers as [string, string, string];
      const readClose = (t: string) => w.reads.event.kind === 'read' ? w.reads.event.value.markets.find((m) => m.ticker === t)!.closeTs : null;
      expect(readClose(a)).not.toBeNull();
      const { payoff } = buildEventParts(w.input({ infos: new Map([[a, { ...infoWithMarks([]), closeTs: 4242 }], [b, infoWithMarks([])]]) }));
      expect(payoff!.markets.get(a)!.closeTs).toBe(4242);
      expect(payoff!.markets.get(b)!.closeTs).toBe(readClose(b)); // the hub holds none: the read's
      expect(payoff!.markets.get(c)!.closeTs).toBe(readClose(c)); // no info at all: the read's
    });

    it("gives a market the merged strike type and bounds: the hub's over the read's", async () => {
      const w = await world();
      const b = w.tickers[1]!;
      const info: LiveMarketInfo = { ...infoWithMarks([]), strikes: { strikeType: 'greater', floorStrike: '91', capStrike: '92', customStrike: null } };
      const { payoff } = buildEventParts(w.input({ infos: new Map([[b, info]]) }));
      expect(payoff!.markets.get(b)).toMatchObject({ strikeType: 'greater', floorStrike: '91', capStrike: '92' });
      // Another market, with no live strikes, keeps the read's (C is 'between' 73 and 74; the read holds the strikes as exact decimal text).
      expect(payoff!.markets.get(w.tickers[2]!)).toMatchObject({ strikeType: 'between', floorStrike: '73', capStrike: '74' });
    });

    it("keeps the raw results when the pricing core throws: input-invalid for the one that was being worked, and nothing for the other", async () => {
      const w = await world();
      vi.mocked(fairProbabilities).mockImplementationOnce(() => {
        throw new RangeError('invented');
      });
      const proven = buildEventParts(w.input({ onError: vi.fn() })).payoff!;
      expect(proven.fair).toEqual({ kind: 'withheld', reason: 'input-invalid' });
      expect(proven.distribution).toBeNull();

      const l = await ladder();
      vi.mocked(thresholdView).mockImplementationOnce(() => {
        throw new RangeError('invented');
      });
      const threshold = buildEventParts(l.input({ onError: vi.fn() })).payoff!;
      expect(threshold.fair).toBeNull();
      expect(threshold.distribution).toEqual({ kind: 'withheld', reason: 'input-invalid' });
    });

    it("keeps a threshold event's distribution when its ladder is withheld", async () => {
      const w = await ladder();
      const actual = await vi.importActual<typeof import('../pricing/threshold')>('../pricing/threshold');
      let real: ReturnType<typeof actual.thresholdView> = null;
      vi.mocked(thresholdView).mockImplementationOnce((input) => {
        real = actual.thresholdView(input);
        if (real === null) throw new Error('expected a threshold view');
        return { ...real, ladder: { kind: 'withheld', reason: 'price-unusable' } };
      });
      const { view, payoff } = buildEventParts(w.input());
      expect(real!.distribution.kind).toBe('value');
      expect(view.probability).toEqual({ kind: 'none', reason: 'price-unusable' });
      expect(payoff!.fair).toBeNull();
      expect(payoff!.distribution).toEqual(real!.distribution);
    });

    it("carries the event's own mutuallyExclusive, and the clock it was given", async () => {
      const w = await world();
      const now = Math.floor(Date.now() / 1000) + 7;
      const ex = buildEventParts(w.input({ now })).payoff!;
      expect(ex.mutuallyExclusive).toBe(true);
      expect(ex.now).toBe(now);
      const l = await ladder();
      const open = buildEventParts(l.input()).payoff!;
      expect(open.mutuallyExclusive).toBe(false);
    });

    it("takes holdsAny from the positions read only when it is 'read'", async () => {
      const w = await world();
      const positions = (state: 'read' | 'failed' | 'reading', value: boolean | null) => ({ ...NO_KEY_ACCOUNT, positions: { state, value, readAt: 1 } });
      expect(buildEventParts(w.input({ account: positions('read', true) })).payoff!.holdsAny).toBe(true);
      expect(buildEventParts(w.input({ account: positions('read', false) })).payoff!.holdsAny).toBe(false);
      expect(buildEventParts(w.input({ account: positions('failed', true) })).payoff!.holdsAny).toBeNull();
      expect(buildEventParts(w.input({ account: positions('reading', null) })).payoff!.holdsAny).toBeNull();
    });

    it("passes the owner's values through, and the default interest rate is 3.5%", async () => {
      const w = await world();
      const values = new Map([[w.tickers[0]!, 250]]);
      expect(buildEventParts(w.input({ owner: { state: 'ready', method: 'power', values } })).payoff!.owner).toBe(values);
      expect(DEFAULT_VALUE_SETTINGS.interestRate).toBe(0.035);
    });

    it('has the protocol defaults for the value settings', () => {
      expect(DEFAULT_VALUE_SETTINGS).toEqual({ bankroll: null, kellyFraction: 0.25, spreadThreshold: 1000, referenceSize: 100, interestRate: 0.035 });
    });
  });

  describe("the owner's side", () => {
    const priced = async () => {
      const w = await world();
      [2000, 3500, 2500, 1500, 1000].forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      return w;
    };

    it.each<FairMethod>(['power', 'multiplicative', 'shin', 'worst-case'])("gives the %s method to the pricing, names it as the probabilities' source, and uses its numbers", async (method) => {
      const w = await priced();
      const v = buildEventView(w.input({ method }));
      expect(vi.mocked(fairProbabilities).mock.lastCall?.[0].method).toBe(method);
      expect(v.probability).toEqual({ kind: 'fair', method });
      // The rows carry that method's own numbers: the same call made directly gives the same probabilities.
      const direct = vi.mocked(fairProbabilities).mock.results.at(-1)!.value;
      if (direct.kind !== 'value') throw new Error('expected fair probabilities');
      expect(v.markets.map((m) => m.probability)).toEqual(direct.value.markets.map((m: { yes: number }) => m.yes));
    });

    it("draws the distribution's bins from the event's method, and names that method", async () => {
      const w = await priced();
      const power = buildEventView(w.input({ method: 'power' }));
      const shin = buildEventView(w.input({ method: 'shin' }));
      if (power.distribution.kind !== 'value' || shin.distribution.kind !== 'value') throw new Error('expected distributions');
      expect(power.distribution.method).toBe('power');
      expect(shin.distribution.method).toBe('shin');
      // The bins carry each method's own numbers, which differ, and each set is what that method gave the rows.
      expect(shin.distribution.bins.map((b) => b.p)).not.toEqual(power.distribution.bins.map((b) => b.p));
      expect(shin.distribution.bins.map((b) => b.p)).toEqual(shin.markets.map((m) => m.probability));
    });

    it("gives worst-case's distribution power's bins, marked power, while the rows stay worst-case", async () => {
      const w = await priced();
      const power = buildEventView(w.input({ method: 'power' }));
      const worst = buildEventView(w.input({ method: 'worst-case' }));
      if (power.distribution.kind !== 'value' || worst.distribution.kind !== 'value') throw new Error('expected distributions');
      expect(worst.distribution.method).toBe('power');
      expect(worst.distribution.bins).toEqual(power.distribution.bins);
      // Worst-case's YES values are a per-side bound that sums below 100%: no forecast, and not what the bins show.
      expect(worst.probability).toEqual({ kind: 'fair', method: 'worst-case' });
      expect(worst.markets.map((m) => m.probability)).not.toEqual(power.markets.map((m) => m.probability));
      expect(worst.markets.reduce((sum, m) => sum + m.probability!, 0)).toBeLessThan(1);
      expect(worst.distribution.bins.reduce((sum, b) => sum + b.p, 0)).toBeCloseTo(1, 9);
    });

    it('takes a different method to different numbers, the arbitrage flag not depending on it', async () => {
      const w = await priced();
      const a = buildEventView(w.input({ method: 'power' }));
      const b = buildEventView(w.input({ method: 'multiplicative' }));
      expect(b.markets.map((m) => m.probability)).not.toEqual(a.markets.map((m) => m.probability));
      expect(b.arbitrage).toEqual(a.arbitrage);
    });

    it("gives each market the owner's value by its ticker, or null, and never changes the probabilities", async () => {
      const w = await priced();
      const plain = buildEventView(w.input());
      const values = new Map([[w.tickers[1]!, 400], [w.tickers[3]!, 0]]);
      const v = buildEventView(w.input({ owner: { state: 'ready', method: 'power', values } }));
      expect(v.markets.map((m) => m.mine)).toEqual([null, 400, null, 0, null]);
      expect(v.markets.map((m) => m.probability)).toEqual(plain.markets.map((m) => m.probability));
      expect(plain.markets.every((m) => m.mine === null)).toBe(true);
    });

    it("carries the owner's method, state and notice; a store that is still loading shows as loading, and a notice only when there is one", async () => {
      const w = await priced();
      const owner = (more: Partial<ViewInput['owner']>): ViewInput['owner'] => ({ state: 'ready', method: 'shin', values: new Map(), ...more });
      expect(buildEventView(w.input({ owner: owner({}) })).owner).toEqual({ state: 'ready', method: 'shin' });
      expect(buildEventView(w.input({ owner: owner({ state: 'failed' }) })).owner).toEqual({ state: 'failed', method: 'shin' });
      expect(buildEventView(w.input({ owner: owner({ state: 'loading' }) })).owner).toEqual({ state: 'loading', method: 'shin' });
      expect(buildEventView(w.input({ owner: owner({ notice: 'restored-from-backup' }) })).owner).toEqual({ state: 'ready', method: 'shin', notice: 'restored-from-backup' });
    });

    it('carries the owner on the view before any read, which has no rows to hold values', async () => {
      const w = await world();
      const v = buildEventView(w.input({ reads: null, owner: { state: 'ready', method: 'worst-case', notice: 'started-empty', values: new Map([[w.tickers[0]!, 500]]) } }));
      expect(v.markets).toEqual([]);
      expect(v.owner).toEqual({ state: 'ready', method: 'worst-case', notice: 'started-empty' });
    });
  });

  describe('expected value and Kelly', () => {
    type Account = ViewInput['account'];
    const account = (over: { portfolio?: Partial<Account['portfolio']>; positions?: Partial<Account['positions']> } = {}): Account => ({
      portfolio: { state: 'read', value: 2_000_000_000, readAt: 1_800_000_000, ...over.portfolio },
      positions: { state: 'read', value: false, readAt: 1_800_000_000, ...over.positions },
    });
    const settings = (more: Partial<ViewInput['valueSettings']> = {}): ViewInput['valueSettings'] => ({ ...DEFAULT_VALUE_SETTINGS, ...more });
    const owns = (values: Record<string, number>): ViewInput['owner'] => ({ state: 'ready', method: 'power', values: new Map(Object.entries(values)) });
    /** A deep book (1,000 contracts a side) at the given best bid and ask. */
    const deep = (bid: number, ask: number) => liveBook([[bid, 100_000]], [[ask, 100_000]]);
    /** What `q` 0.01-contracts cost at `ask` with the fee bound, by the cost formula at multiplier 1 and the cent grid: the price, the rounded-up 7 q p (10000 - p) / 10^6, the fills term q and 10000. */
    const costOf = (ask: number, q: number) => q * ask + Math.ceil((7 * q * ask * (10_000 - ask)) / 1e6) + q + 10_000;

    const ev = (side: SideValues): ExpectedValueView => {
      if (side.ev.kind !== 'value') throw new Error(`expected a value, got ${side.ev.reason}`);
      return side.ev.value;
    };
    const kellyOf = (side: SideValues): KellyView => {
      if (side.kelly.kind !== 'value') throw new Error(`expected a size, got ${side.kelly.reason}`);
      return side.kelly.value;
    };
    const withheld = (f: ValueFigure<unknown>) => (f.kind === 'withheld' ? f.reason : 'a value');

    /** An example market: YES at 40¢, the YES bid at 38¢ (so NO at 62¢), deep, with the owner's probability 45%. */
    const specMarket = async (more: Partial<ViewInput> = {}) => {
      const w = await world();
      book(w, w.tickers[0]!, deep(3800, 4000));
      const view = (later: Partial<ViewInput> = {}) =>
        buildEventView(w.input({ owner: owns({ [w.tickers[0]!]: 450 }), account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }), ...more, ...later }));
      return { w, view };
    };

    /** A proven three-market event with the reference prices 0.05, 0.90 and 0.10. */
    const three = async () => {
      const markets: typeof E1 = [
        ['A', { strike_type: 'less', floor_strike: null, cap_strike: 71, yes_sub_title: '70 or below' }],
        ['B', { strike_type: 'between', floor_strike: 71, cap_strike: 74, yes_sub_title: '71 to 74' }],
        above('C', 74),
      ];
      const w = await world({ markets });
      [deep(400, 600), deep(8900, 9100), deep(900, 1100)].forEach((b, n) => book(w, w.tickers[n]!, b));
      return w;
    };

    it("gives each side's expected value at the reference size on the owner's basis", async () => {
      const { view } = await specMarket();
      const mine = view().markets[0]!.value.mine;
      // YES at 40¢ with p 0.45: $0.4269 a contract with the fee bound, so $0.0231 and 5.41%.
      expect(mine.yes.probability).toBe(0.45);
      expect(ev(mine.yes)).toMatchObject({ quantity: 100, cost: 426_900, price: 4000 });
      expect(ev(mine.yes).perContract).toBeCloseTo(0.0231, 9);
      expect(ev(mine.yes).percent).toBeCloseTo(5.41, 2);
      // NO at 62¢ (the YES bid at 38¢) with 1 - p = 0.55: $0.646592, so -$0.0966 and -14.94%.
      expect(mine.no.probability).toBeCloseTo(0.55, 12);
      expect(ev(mine.no)).toMatchObject({ quantity: 100, cost: 646_592, price: 6200 });
      expect(ev(mine.no).perContract).toBeCloseTo(-0.096592, 9);
      expect(ev(mine.no).percent).toBeCloseTo(-14.94, 2);
    });

    it("takes NO's probability from the integer tenths, so 70% gives exactly 0.3 for NO", async () => {
      const { w, view } = await specMarket();
      const mine = view({ owner: owns({ [w.tickers[0]!]: 700 }) }).markets[0]!.value.mine;
      expect(mine.yes.probability).toBe(0.7);
      expect(mine.no.probability).toBe(0.3);
    });

    it('prices the reference size the settings give: 100 contracts cost $41.70, a share of 7.91%', async () => {
      const { view } = await specMarket({ valueSettings: settings({ bankroll: 2_000_000_000, referenceSize: 10_000 }) });
      const yes = view().markets[0]!.value.mine.yes;
      expect(ev(yes)).toMatchObject({ quantity: 10_000, cost: 41_700_000, price: 4000 });
      expect(ev(yes).perContract).toBeCloseTo(0.033, 9);
      expect(ev(yes).percent).toBeCloseTo(7.91, 2);
    });

    it("sizes Kelly with a typed bankroll: 48.31 contracts costing $20.150439", async () => {
      const { view } = await specMarket();
      const m = view().markets[0]!.value.mine;
      const k = kellyOf(m.yes);
      expect(k).toMatchObject({ quantity: 4831, cost: 20_150_439, stake: 20_153_550, bankroll: 2_000_000_000, cappedByBook: false });
      expect(k.fullKelly).toBeCloseTo(0.040307, 6);
      expect(k.usedFraction).toBeCloseTo(0.010077, 6);
      // NO is priced at 62¢ against 0.55: no edge.
      expect(withheld(m.no.kelly)).toBe('no-edge');
    });

    it("sizes Kelly at a reference size other than the default: 67.86 contracts costing $28.300834", async () => {
      const { view } = await specMarket({ valueSettings: settings({ bankroll: 2_000_000_000, referenceSize: 10_000 }) });
      const k = kellyOf(view().markets[0]!.value.mine.yes);
      // c 0.4170 at 100 contracts: f 0.056604, a quarter of it staked, $28.301886 of $2,000; 67.87 contracts would cost $28.305003.
      expect(k).toMatchObject({ quantity: 6786, cost: 28_300_834, bankroll: 2_000_000_000, cappedByBook: false });
      expect(k.stake).toBe(28_301_886);
      expect(k.fullKelly).toBeCloseTo(0.056604, 6);
      expect(k.usedFraction).toBeCloseTo(0.014151, 6);
      expect(costOf(4000, 6787)).toBe(28_305_003);
    });

    it('sizes Kelly with the fraction the settings give: half Kelly stakes twice a quarter, at the same full Kelly', async () => {
      const { view } = await specMarket();
      const quarter = kellyOf(view().markets[0]!.value.mine.yes);
      const half = kellyOf(view({ valueSettings: settings({ bankroll: 2_000_000_000, kellyFraction: 0.5 }) }).markets[0]!.value.mine.yes);
      expect(half.fullKelly).toBe(quarter.fullKelly);
      expect(half.usedFraction).toBeCloseTo(0.5 * 0.040307, 5);
      expect(Math.abs(half.stake - 2 * quarter.stake)).toBeLessThanOrEqual(1);
      // The quantity is the most the stake buys, by the cost formula: one more 0.01 contract would cost more than the stake.
      expect(half.quantity).toBeGreaterThan(quarter.quantity);
      expect(costOf(4000, half.quantity)).toBe(half.cost);
      expect(half.cost).toBeLessThanOrEqual(half.stake);
      expect(costOf(4000, half.quantity + 1)).toBeGreaterThan(half.stake);
    });

    describe('the arbitrage flag at the reference size', () => {
      /** An example: asks 30¢, 33¢ and 30¢ (the YES bids a little under). */
      const asks = async () => {
        const w = await three();
        [deep(2900, 3000), deep(3200, 3300), deep(2900, 3000)].forEach((b, n) => book(w, w.tickers[n]!, b));
        return w;
      };
      const yesSide = (v: ReturnType<typeof buildEventView>) => {
        if (v.arbitrage.kind !== 'value' || v.arbitrage.yes.kind !== 'value') throw new Error('expected a flag');
        const { cost, payout, profit, flagged } = v.arbitrage.yes;
        return { quantity: v.arbitrage.quantity, cost, payout, profit, flagged };
      };

      it('is not flagged at one contract: the set costs $1.005177 against $1', async () => {
        const w = await asks();
        const y = yesSide(buildEventView(w.input()));
        expect(y).toMatchObject({ quantity: 100, cost: costOf(3000, 100) * 2 + costOf(3300, 100), payout: 1_000_000, flagged: false });
        expect(y.cost).toBe(1_005_177);
      });

      it('is flagged at 100 contracts when the setting says so: $97.5477 against $100, a profit of $2.4523', async () => {
        const w = await asks();
        const y = yesSide(buildEventView(w.input({ valueSettings: settings({ referenceSize: 10_000 }) })));
        expect(y).toMatchObject({ quantity: 10_000, cost: 97_547_700, payout: 100_000_000, profit: 2_452_300, flagged: true });
      });

      it('takes a book too thin for the reference size as not enough size', async () => {
        const w = await asks();
        book(w, w.tickers[1]!, liveBook([[3200, 100_000]], [[3300, 5000]])); // 50 contracts at the ask
        const v = buildEventView(w.input({ valueSettings: settings({ referenceSize: 10_000 }) }));
        if (v.arbitrage.kind !== 'value') throw new Error('expected a flag');
        expect(v.arbitrage.yes).toEqual({ kind: 'withheld', reason: 'not-enough-size' });
      });
    });

    describe('until the settings have been read', () => {
      it('withholds every expected value and Kelly size, on both bases and both sides, but still shows the probabilities', async () => {
        const w = await three();
        const own = owns(Object.fromEntries(w.tickers.map((t) => [t, 450])));
        const v = buildEventView(w.input({ settingsRead: false, owner: own, account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }) }));
        for (const m of v.markets) {
          for (const side of [m.value.fair.yes, m.value.fair.no, m.value.mine.yes, m.value.mine.no]) {
            expect([withheld(side.ev), withheld(side.kelly)]).toEqual(['settings-not-read', 'settings-not-read']);
          }
        }
        // The probabilities show, YES and NO each their own.
        const fair = v.markets[1]!.value.fair;
        expect(fair.yes.probability).toBeCloseTo(0.88883, 5);
        expect(fair.no.probability).toBeCloseTo(1 - 0.88883, 5);
        expect(v.markets[1]!.value.mine.yes.probability).toBe(0.45);
        expect(v.markets[1]!.probability).toBeCloseTo(0.88883, 5);
        // Read, the same input gives figures.
        const read = buildEventView(w.input({ settingsRead: true, owner: own, account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }) }));
        expect(read.markets[1]!.value.mine.yes.ev.kind).toBe('value');
        expect(read.markets[1]!.value.fair.yes.ev.kind).toBe('value');
      });

      it('keeps the word of a market that has no figures for another reason', async () => {
        const w = await three();
        const v = buildEventView(w.input({ settingsRead: false }));
        // The owner has no value for any market: that basis says so, as it did before.
        expect(withheld(v.markets[0]!.value.mine.yes.ev)).toBe('no-probability');
      });

      it('withholds the arbitrage flag, and shows it once the settings are read', async () => {
        const w = await three();
        expect(buildEventView(w.input({ settingsRead: false })).arbitrage).toEqual({ kind: 'withheld', reason: 'settings-not-read' });
        expect(buildEventView(w.input({ settingsRead: true })).arbitrage.kind).toBe('value');
      });

      it("keeps the flag's own reason while the settings are unread, and withholds as settings-not-read only a flag that would give a value", async () => {
        const w = await three();
        // Not proven (a session change voids the proof): the proof's reason, not the settings'.
        const unproven = buildEventView(w.input({ settingsRead: false, sessionChanged: true })).arbitrage;
        expect(unproven).toEqual({ kind: 'withheld', reason: 'not-proven' });
        expect(buildEventView(w.input({ settingsRead: true, sessionChanged: true })).arbitrage).toEqual(unproven);
      });

      it('says the settings are being read and has no bankroll, typed or from the portfolio, until they are read', async () => {
        const { view } = await specMarket();
        const before = view({ settingsRead: false }).account;
        expect(before.settings).toBe('reading');
        expect(before.bankroll).toBeNull();
        expect(before.portfolio.state).toBe('read'); // the reads themselves still go through
        const after = view().account;
        expect(after.settings).toBe('read');
        expect(after.bankroll).toEqual({ source: 'typed', value: 2_000_000_000 });
        // Before any read of the event the account still says so.
        const empty = view({ settingsRead: false, reads: null }).account;
        expect([empty.settings, empty.bankroll]).toEqual(['reading', null]);
      });
    });

    it('says which of the three it is when the positions are not known: no read key, a read that failed, or one still being read', async () => {
      const word = async (positions: Partial<Account['positions']>) => {
        const { view } = await specMarket({ account: account({ positions }) });
        return withheld(view().markets[0]!.value.mine.yes.kelly);
      };
      expect(await word({ state: 'no-key', value: null })).toBe('no-read-key');
      expect(await word({ state: 'failed', value: null })).toBe('positions-failed');
      expect(await word({ state: 'read', value: null })).toBe('positions-failed');
      expect(await word({ state: 'reading', value: null })).toBe('positions-not-yet-known');
    });

    it('takes the typed bankroll over the portfolio value, and the portfolio value when none is typed', async () => {
      const typed = await specMarket({ valueSettings: settings({ bankroll: 1_000_000_000 }), account: account({ portfolio: { value: 2_000_000_000 } }) });
      const v1 = typed.view();
      expect(v1.account.bankroll).toEqual({ source: 'typed', value: 1_000_000_000 });
      const k1 = kellyOf(v1.markets[0]!.value.mine.yes);
      expect(k1.bankroll).toBe(1_000_000_000);
      expect(Math.abs(k1.stake - 10_076_775)).toBeLessThanOrEqual(1); // half the $2,000 example's stake

      const portfolio = await specMarket({ valueSettings: settings({ bankroll: null }) });
      const v2 = portfolio.view();
      expect(v2.account.bankroll).toEqual({ source: 'portfolio', value: 2_000_000_000 });
      expect(kellyOf(v2.markets[0]!.value.mine.yes)).toMatchObject({ bankroll: 2_000_000_000, stake: 20_153_550, quantity: 4831 });
    });

    it('has no bankroll from a portfolio read that failed, even with an older value in hand, and says so', async () => {
      const s = await specMarket({ valueSettings: settings({ bankroll: null }), account: account({ portfolio: { state: 'failed', value: 2_000_000_000 } }) });
      const v = s.view();
      expect(v.account.bankroll).toBeNull();
      expect(v.account.portfolio).toEqual({ state: 'failed', value: 2_000_000_000, readAt: 1_800_000_000 });
      expect(withheld(v.markets[0]!.value.mine.yes.kelly)).toBe('no-bankroll');
      // Expected value doesn't need a bankroll.
      expect(v.markets[0]!.value.mine.yes.ev.kind).toBe('value');
    });

    it.each([
      ['holds something', { state: 'read', value: true }, 'holds-position'],
      ['could not be read', { state: 'failed', value: null }, 'positions-failed'],
      ['is being read', { state: 'reading', value: null }, 'positions-not-yet-known'],
      ['has no read key', { state: 'no-key', value: null }, 'no-read-key'],
      ['succeeded without an answer', { state: 'read', value: null }, 'positions-failed'],
      ['could not be read, with an older answer that holds something in hand', { state: 'failed', value: true }, 'positions-failed'],
      ['could not be read, with an older answer that holds nothing in hand', { state: 'failed', value: false }, 'positions-failed'],
      ['is being read, with an older answer that holds something in hand', { state: 'reading', value: true }, 'positions-not-yet-known'],
      ['is being read, with an older answer that holds nothing in hand', { state: 'reading', value: false }, 'positions-not-yet-known'],
    ] as const)('withholds Kelly, with its word, when the positions read %s', async (_what, positions, reason) => {
      const { view } = await specMarket({ account: account({ positions }) });
      const m = view().markets[0]!.value.mine;
      expect(withheld(m.yes.kelly)).toBe(reason);
      // The positions don't touch expected value, nor Kelly's earlier gates: NO has no edge whatever they say.
      expect(m.yes.ev.kind).toBe('value');
      expect(withheld(m.no.kelly)).toBe('no-edge');
    });

    it('carries both account reads as given, holdsAny included', async () => {
      const { view } = await specMarket({ account: account({ positions: { state: 'read', value: true, readAt: 1_800_000_050 } }) });
      expect(view().account).toEqual({
        settings: 'read',
        portfolio: { state: 'read', value: 2_000_000_000, readAt: 1_800_000_000 },
        positions: { state: 'read', holdsAny: true, readAt: 1_800_000_050 },
        bankroll: { source: 'typed', value: 2_000_000_000 },
      });
    });

    it('withholds every figure of a basis with no probability for the market, with the word for it', async () => {
      const w = await world();
      book(w, w.tickers[0]!, deep(3800, 4000));
      book(w, w.tickers[1]!, deep(3800, 4000));
      const v = buildEventView(w.input({ owner: owns({ [w.tickers[1]!]: 1500 }) }));
      const mine = v.markets[0]!.value.mine; // the owner has no value for A
      for (const side of [mine.yes, mine.no]) {
        expect(side.probability).toBeNull();
        expect([withheld(side.ev), withheld(side.kelly)]).toEqual(['no-probability', 'no-probability']);
      }
      // A value that isn't a probability can't be used: input-invalid, not computed.
      const bad = v.markets[1]!.value.mine;
      expect([bad.yes.probability, withheld(bad.yes.ev), withheld(bad.no.kelly)]).toEqual([null, 'input-invalid', 'input-invalid']);
    });

    it('withholds everything of a market that pays a fraction, the probability too, and keeps the other markets', async () => {
      const markets = E1.map(([k, m]): (typeof E1)[number] => [k, k === 'C' ? { ...m, notional_value_dollars: '0.5000' } : m]);
      const w = await world({ markets });
      [0, 2].forEach((n) => book(w, w.tickers[n]!, deep(3800, 4000)));
      const own = owns(Object.fromEntries(w.tickers.map((t) => [t, 450])));
      const v = buildEventView(w.input({ owner: own, valueSettings: settings({ bankroll: 2_000_000_000 }), account: account() }));
      for (const basis of [v.markets[2]!.value.fair, v.markets[2]!.value.mine]) {
        for (const side of [basis.yes, basis.no]) {
          expect(side.probability).toBeNull();
          expect([withheld(side.ev), withheld(side.kelly)]).toEqual(['not-one-dollar', 'not-one-dollar']);
        }
      }
      expect(ev(v.markets[0]!.value.mine.yes).cost).toBe(426_900);
    });

    it("withholds with the pricing core's word when the fee is not known or the price cannot be used", async () => {
      const { w, view } = await specMarket();
      const flat: LiveFeeUpdate = { eventTicker: EVENT, feeTypeOverride: 'flat', feeMultiplierOverride: '1', receivedAt: Math.floor(Date.now() / 1000) };
      const m = view({ feeUpdates: [flat] }).markets[0]!.value.mine;
      expect([withheld(m.yes.ev), withheld(m.yes.kelly)]).toEqual(['fee-type-not-supported', 'fee-type-not-supported']);
      // A book that isn't live can't be priced from.
      book(w, w.tickers[0]!, liveBook([[3800, 100_000]], [[4000, 100_000]], { reliable: false }));
      expect(withheld(view().markets[0]!.value.mine.no.ev)).toBe('price-unusable');
    });

    it('withholds a side with no ask: no expected value, and Kelly says there is not enough size', async () => {
      const w = await world();
      book(w, w.tickers[0]!, liveBook([[3800, 100_000]], []));
      const v = buildEventView(w.input({ owner: owns({ [w.tickers[0]!]: 450 }), account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }) }));
      const mine = v.markets[0]!.value.mine;
      expect([withheld(mine.yes.ev), withheld(mine.yes.kelly)]).toEqual(['not-enough-size', 'not-enough-size']);
      expect(mine.no.ev.kind).toBe('value'); // the NO ask comes from the bid
    });

    it('tells onError and withholds with input-invalid when the pricing refuses a setting, and keeps the rest of the view', async () => {
      const { view } = await specMarket();
      const onError = vi.fn();
      const v = view({ valueSettings: settings({ bankroll: 2_000_000_000, referenceSize: 0 }), onError });
      const yes = v.markets[0]!.value.mine.yes;
      expect([withheld(yes.ev), withheld(yes.kelly)]).toEqual(['input-invalid', 'input-invalid']);
      expect(onError.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(['expected value', 'kelly']));
      expect(v.coverage).toEqual({ kind: 'proven' });
      // A Kelly fraction past 1 spoils only Kelly.
      const frac = view({ valueSettings: settings({ bankroll: 2_000_000_000, kellyFraction: 2 }), onError: vi.fn() }).markets[0]!.value.mine.yes;
      expect([frac.ev.kind, withheld(frac.kelly)]).toEqual(['value', 'input-invalid']);
    });

    it("gives a proven event's markets their fair probabilities on the fair basis, YES and NO each, with the expected value and Kelly of each", async () => {
      const w = await three();
      const v = buildEventView(w.input({ account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }) }));
      expect(v.coverage).toEqual({ kind: 'proven' });
      // The power method on this event's reference prices: 0.035055, 0.888830, 0.076114.
      const fair = v.markets.map((m) => m.value.fair);
      [0.035055, 0.88883, 0.076114].forEach((p, n) => {
        expect(fair[n]!.yes.probability).toBeCloseTo(p, 5);
        expect(fair[n]!.no.probability).toBeCloseTo(1 - p, 5);
      });
      // B: YES at the 91¢ ask against 0.88883, NO at the 11¢ ask (the YES bid at 89¢) against 0.11117.
      expect(ev(fair[1]!.yes).cost).toBe(costOf(9100, 100));
      expect(ev(fair[1]!.yes).perContract).toBeCloseTo(0.88883 - costOf(9100, 100) / 1e6, 5);
      expect(ev(fair[1]!.no).cost).toBe(costOf(1100, 100));
      expect(ev(fair[1]!.no).perContract).toBeCloseTo(0.11117 - costOf(1100, 100) / 1e6, 5);
      expect(ev(fair[1]!.no).percent).toBeCloseTo(((0.11117 * 1_000_000) / costOf(1100, 100) - 1) * 100, 3);
      // C's YES side, at the 11¢ ask against 0.076114, has no edge, so no Kelly size.
      expect(withheld(fair[2]!.yes.kelly)).toBe('no-edge');
      // None of the owner's values are set: that basis has nothing.
      expect(withheld(v.markets[1]!.value.mine.yes.ev)).toBe('no-probability');
    });

    it("gives worst-case's NO its own bound, one minus the highest of the three methods, never one minus its YES", async () => {
      const w = await three();
      const v = buildEventView(w.input({ method: 'worst-case', account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }) }));
      const [a, b, c] = v.markets.map((m) => m.value.fair);
      // The lowest of the three methods for YES, one minus the highest for NO.
      expect(b!.yes.probability).toBeCloseTo(0.857143, 5);
      expect(b!.no.probability).toBeCloseTo(1 - 0.88883, 5); // power's is the highest for B
      expect(b!.no.probability).not.toBeCloseTo(1 - 0.857143, 2); // not 1 minus YES
      expect(a!.yes.probability).toBeCloseTo(0.035055, 5);
      expect(a!.no.probability).toBeCloseTo(1 - 0.047619, 5);
      expect(c!.yes.probability).toBeCloseTo(0.076114, 5);
      expect(c!.no.probability).toBeCloseTo(1 - 0.095238, 5);
      // The expected value of B's NO uses that bound.
      expect(ev(b!.no).perContract).toBeCloseTo(1 - 0.88883 - costOf(1100, 100) / 1e6, 5);
      // The row's own probability stays the YES bound.
      expect(v.markets[1]!.probability).toBeCloseTo(0.857143, 5);
    });

    it('takes the fair basis from the chosen method: the expected value moves with it', async () => {
      const w = await three();
      const power = buildEventView(w.input({ account: account() })).markets[1]!.value.fair.yes;
      const mult = buildEventView(w.input({ method: 'multiplicative', account: account() })).markets[1]!.value.fair.yes;
      expect(mult.probability).toBeCloseTo(0.857143, 5);
      expect(ev(mult).perContract).toBeLessThan(ev(power).perContract);
    });

    it("withholds the fair basis on a threshold ladder, whose reference prices are no fair probabilities, and keeps the owner's", async () => {
      const w = await world({ markets: [above('A', 70), above('B', 80), above('C', 90), above('D', 100)], event: { mutually_exclusive: false } });
      [8050, 5550, 6050, 2050].forEach((mid, i) => book(w, w.tickers[i]!, deep(mid - 100, mid + 100)));
      const v = buildEventView(w.input({ owner: owns({ [w.tickers[0]!]: 900 }), account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }) }));
      expect(v.probability).toEqual({ kind: 'reference' });
      expect(v.markets[0]!.probability).toBe(0.805); // the ladder's own number is untouched
      for (const m of v.markets) {
        for (const side of [m.value.fair.yes, m.value.fair.no]) {
          expect(side.probability).toBeNull();
          expect([withheld(side.ev), withheld(side.kelly)]).toEqual(['not-proven', 'not-proven']);
        }
      }
      // The owner's 90% against the 81.5¢ ask: a value on a market of any event that pays $1.
      expect(v.markets[0]!.value.mine.yes.probability).toBe(0.9);
      expect(ev(v.markets[0]!.value.mine.yes).cost).toBe(costOf(8150, 100));
    });

    it('withholds the fair basis with not-proven on an event that is not proven, and with the core\'s own word when the fair gate holds it back', async () => {
      const unproven = await world({ event: { mutually_exclusive: false } });
      expect(withheld(buildEventView(unproven.input()).markets[0]!.value.fair.yes.ev)).toBe('not-proven');
      // One market with a wide spread and no last trade has no reference price: the event has no fair probabilities.
      const w = await three();
      book(w, w.tickers[0]!, deep(100, 4100));
      const v = buildEventView(w.input({ account: account() }));
      expect(v.coverage).toEqual({ kind: 'proven' });
      for (const m of v.markets) expect([withheld(m.value.fair.yes.ev), withheld(m.value.fair.no.kelly)]).toEqual(['price-unusable', 'price-unusable']);
    });

    it('passes the spread threshold to the fair probabilities: a 20¢ spread takes the mid only when the setting allows it', async () => {
      const w = await three();
      book(w, w.tickers[0]!, deep(100, 2100)); // a 20¢ spread: a mid of 0.11
      const wide = buildEventView(w.input({ method: 'multiplicative', valueSettings: settings({ spreadThreshold: 2000 }), account: account() }));
      // 0.11, 0.90 and 0.10 over their sum 1.11.
      [0.11 / 1.11, 0.9 / 1.11, 0.1 / 1.11].forEach((p, n) => {
        expect(wide.markets[n]!.probability).toBeCloseTo(p, 9);
        expect(wide.markets[n]!.value.fair.yes.probability).toBeCloseTo(p, 9);
      });
      // At the default 10¢ the market has no reference price (no last trade), so the event has no fair probabilities at all.
      const dflt = buildEventView(w.input({ method: 'multiplicative', account: account() }));
      expect(dflt.markets.map((m) => m.probability)).toEqual([null, null, null]);
      expect(withheld(dflt.markets[0]!.value.fair.yes.ev)).toBe('price-unusable');
      // A spread of exactly the threshold still takes the mid; one unit under it doesn't.
      expect(buildEventView(w.input({ method: 'multiplicative', valueSettings: settings({ spreadThreshold: 1999 }) })).markets[0]!.probability).toBeNull();
    });

    it("passes the spread threshold to a threshold ladder's reference prices", async () => {
      const w = await world({ markets: [above('A', 70), above('B', 80)], event: { mutually_exclusive: false } });
      book(w, w.tickers[0]!, liveBook([[7000, 1000]], [[9000, 1000]])); // a 20¢ spread
      book(w, w.tickers[1]!, around(3050));
      expect(buildEventView(w.input()).markets.map((m) => m.probability)).toEqual([null, 0.305]);
      expect(buildEventView(w.input({ valueSettings: settings({ spreadThreshold: 2000 }) })).markets.map((m) => m.probability)).toEqual([0.8, 0.305]);
    });

    it('sizes Kelly at the reference size the settings give: a size that reaches a dearer level has no edge', async () => {
      const w = await world();
      // One contract at 40¢, then a lot at 50¢: against the owner's 45%, one contract has an edge and 100 do not.
      book(w, w.tickers[0]!, liveBook([[3800, 100_000]], [[4000, 100], [5000, 100_000]]));
      const at = (referenceSize: number) =>
        buildEventView(w.input({ owner: owns({ [w.tickers[0]!]: 450 }), account: account(), valueSettings: settings({ bankroll: 2_000_000_000, referenceSize }) })).markets[0]!.value.mine.yes;
      expect(kellyOf(at(100)).quantity).toBeGreaterThan(0);
      expect(withheld(at(10_000).kelly)).toBe('no-edge');
    });

    it('says when the size is cut by the book: the stake would buy more than the 10 contracts at the ask', async () => {
      const w = await world();
      book(w, w.tickers[0]!, liveBook([[3800, 100_000]], [[4000, 1000]]));
      const mine = buildEventView(w.input({ owner: owns({ [w.tickers[0]!]: 450 }), account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }) })).markets[0]!.value.mine;
      expect(kellyOf(mine.yes)).toMatchObject({ quantity: 1000, cappedByBook: true });
    });

    it('withholds everything of a market whose payout is unknown, with its own word, on both bases', async () => {
      const w = await world();
      [0, 1].forEach((n) => book(w, w.tickers[n]!, deep(3800, 4000)));
      const infos = new Map([[tickerOf('B'), infoWithMarks(['floor_strike'])]]);
      const v = buildEventView(w.input({ infos, owner: owns({ [w.tickers[1]!]: 450 }), account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }) }));
      for (const basis of [v.markets[1]!.value.fair, v.markets[1]!.value.mine]) {
        for (const side of [basis.yes, basis.no]) {
          expect(side.probability).toBeNull();
          expect([withheld(side.ev), withheld(side.kelly)]).toEqual(['payout-unknown', 'payout-unknown']);
        }
      }
    });

    it("withholds the Mine basis as owner-not-read while the owner's file is loading or failed, not as no-probability", async () => {
      const w = await world();
      w.tickers.forEach((t) => book(w, t, deep(3800, 4000)));
      for (const state of ['loading', 'failed'] as const) {
        const v = buildEventView(w.input({ owner: { state, method: 'power', values: new Map() }, account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }) }));
        for (const m of v.markets) {
          for (const side of [m.value.mine.yes, m.value.mine.no]) {
            expect(side.probability).toBeNull();
            expect([withheld(side.ev), withheld(side.kelly)]).toEqual(['owner-not-read', 'owner-not-read']);
          }
        }
      }
      const parts = buildEventParts(w.input({ owner: { state: 'loading', method: 'power', values: new Map() } }));
      expect(parts.payoff!.ownerState).toBe('loading');
      expect(buildEventParts(w.input({ owner: { state: 'ready', method: 'power', values: new Map() } })).payoff!.ownerState).toBe('ready');
    });

    it("takes the owner's 0% and 100% as probabilities, and withholds one that is not a probability", async () => {
      const w = await world();
      w.tickers.forEach((t) => book(w, t, deep(3800, 4000)));
      const [a, b, c, d, e] = w.tickers as [string, string, string, string, string];
      const v = buildEventView(w.input({ owner: owns({ [a]: 0, [b]: Number.NaN, [c]: -5, [d]: 1000, [e]: 1001 }), account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }) }));
      const mine = v.markets.map((m) => m.value.mine);
      expect([mine[0]!.yes.probability, mine[0]!.no.probability]).toEqual([0, 1]);
      expect(ev(mine[0]!.yes).perContract).toBeLessThan(0);
      expect([mine[3]!.yes.probability, mine[3]!.no.probability]).toEqual([1, 0]);
      expect(ev(mine[3]!.yes).perContract).toBeGreaterThan(0);
      for (const n of [1, 2, 4]) {
        for (const side of [mine[n]!.yes, mine[n]!.no]) {
          expect(side.probability).toBeNull();
          expect([withheld(side.ev), withheld(side.kelly)]).toEqual(['input-invalid', 'input-invalid']);
        }
      }
    });

    it("withholds the fair basis with not-proven when a threshold ladder is held back, whatever the reason, and not with the ladder's own word", async () => {
      const w = await world({ markets: [above('A', 70), above('B', 80)], event: { mutually_exclusive: false } });
      [7050, 3050].forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      const old = buildEventView(w.input({ now: Math.floor(Date.now() / 1000) + 7200 }));
      expect(old.probability).toEqual({ kind: 'none', reason: 'out-of-date' });
      expect([withheld(old.markets[0]!.value.fair.yes.ev), withheld(old.markets[0]!.value.fair.no.kelly)]).toEqual(['not-proven', 'not-proven']);
      const marked = buildEventView(w.input({ infos: new Map([[tickerOf('B'), infoWithMarks(['floor_strike'])]]) }));
      expect(marked.probability).toEqual({ kind: 'none', reason: 'payout-unknown' });
      expect([withheld(marked.markets[0]!.value.fair.yes.ev), withheld(marked.markets[0]!.value.fair.no.kelly)]).toEqual(['not-proven', 'not-proven']);
    });

    it('withholds the fair basis with input-invalid when the fair probabilities fail, and keeps the owner basis', async () => {
      const w = await three();
      vi.mocked(fairProbabilities).mockImplementationOnce(() => {
        throw new RangeError('invented');
      });
      const v = buildEventView(w.input({ owner: owns({ [w.tickers[1]!]: 450 }), account: account(), valueSettings: settings({ bankroll: 2_000_000_000 }), onError: vi.fn() }));
      for (const m of v.markets) expect([withheld(m.value.fair.yes.ev), withheld(m.value.fair.no.kelly)]).toEqual(['input-invalid', 'input-invalid']);
      expect(ev(v.markets[1]!.value.mine.yes).quantity).toBe(100);
    });

    it('has no bankroll and no read key by default, as the track record\'s snapshots do: Kelly says it needs the read key', async () => {
      const w = await world();
      book(w, w.tickers[0]!, deep(3800, 4000));
      const v = buildEventView(w.input({ owner: owns({ [w.tickers[0]!]: 450 }) }));
      expect(v.account.bankroll).toBeNull();
      expect(v.account.positions.state).toBe('no-key');
      expect(withheld(v.markets[0]!.value.mine.yes.kelly)).toBe('no-read-key');
    });

    it('carries the account and no rows before the first read, the typed bankroll first', async () => {
      const w = await world();
      const v = buildEventView(w.input({ reads: null, account: account({ positions: { state: 'reading', value: null, readAt: null } }), valueSettings: settings({ bankroll: 5_000_000 }) }));
      expect(v.markets).toEqual([]);
      expect(v.account).toEqual({
        settings: 'read',
        portfolio: { state: 'read', value: 2_000_000_000, readAt: 1_800_000_000 },
        positions: { state: 'reading', holdsAny: null, readAt: null },
        bankroll: { source: 'typed', value: 5_000_000 },
      });
    });
  });

  describe('probabilities and the distribution', () => {
    it('gives a proven bracket event its fair probabilities by the power method, and a distribution of one ascending bin per market', async () => {
      const w = await world();
      // Mids of 20, 35, 25, 15 and 10 cents: a book of 105%, so the margin comes off every market.
      [2000, 3500, 2500, 1500, 1000].forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      const v = buildEventView(w.input());
      expect(v.coverage).toEqual({ kind: 'proven' });
      expect(v.probability).toEqual({ kind: 'fair', method: 'power' });
      const ps = v.markets.map((m) => m.probability);
      expect(ps.every((p) => p !== null)).toBe(true);
      expect(ps.reduce((sum, p) => sum! + p!, 0)).toBeCloseTo(1, 9);
      // The favourite loses the least, the longshot the most: each is below its mid, and the order of the mids is kept.
      expect(ps[1]!).toBeGreaterThan(0.3);
      expect(ps[1]!).toBeLessThan(0.35);
      expect(ps[4]!).toBeLessThan(0.1);
      if (v.distribution.kind !== 'value') throw new Error('expected a distribution');
      expect(v.distribution.adjusted).toBe(false);
      expect(v.distribution.method).toBe('power');
      const { bins } = v.distribution;
      expect(bins).toHaveLength(5);
      expect(bins[0]).toMatchObject({ lo: null, hi: 71 });
      expect(bins[4]).toMatchObject({ lo: 76, hi: null });
      expect(bins.slice(1, 4).map((b) => [b.lo, b.hi])).toEqual([[71, 72], [73, 74], [75, 76]]);
      // The bins carry the markets' own probabilities, in the order along the line.
      expect(bins.map((b) => b.p)).toEqual(ps);
      expect(bins.reduce((sum, b) => sum + b.p, 0)).toBeCloseTo(1, 9);
    });

    it("orders the bins along the line even when the read lists the markets out of order, each probability on its own market's bin", async () => {
      const w = await world({ markets: [E1[3]!, E1[0]!, E1[4]!, E1[2]!, E1[1]!] });
      // A different price on every market, so a probability paired with another market's bin would show.
      const mids = [1500, 2000, 1000, 2500, 3500];
      mids.forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      const v = buildEventView(w.input());
      expect(v.coverage).toEqual({ kind: 'proven' });
      if (v.distribution.kind !== 'value') throw new Error('expected a distribution');
      const { bins } = v.distribution;
      expect(bins.map((b) => b.lo)).toEqual([null, 71, 73, 75, 76]);
      expect(v.markets.map((m) => m.ticker)).toEqual([E1[3]!, E1[0]!, E1[4]!, E1[2]!, E1[1]!].map(([k]) => tickerOf(k)));
      expect(new Set(v.markets.map((m) => m.probability)).size).toBe(5);
      // The fair probability follows the price: the market with the largest mid has the largest probability, and so on down.
      const byMid = v.markets.map((m, i) => ({ mid: mids[i]!, p: m.probability! })).sort((a, b) => a.mid - b.mid).map((x) => x.p);
      expect(byMid).toEqual([...byMid].sort((a, b) => a - b));
      expect(v.markets[4]!.probability).toBe(Math.max(...v.markets.map((m) => m.probability!)));
      for (const row of v.markets) {
        const bin = bins.find((b) => b.lo === row.strikeLo && b.hi === row.strikeHi);
        expect(bin, row.ticker).toBeDefined();
        expect(row.probability, row.ticker).toBe(bin!.p);
      }
    });

    it('gives no distribution, with bounds-unknown, when a proven bracket event has a bound that is not a finite number', async () => {
      // Plain decimal text that is exact for the pricing core (so the event is still proven) but is not a finite number as a float.
      const HUGE = '1'.padEnd(401, '0');
      const markets = E1.map(([k, m]): (typeof E1)[number] => [k, k === 'D' ? { ...m, cap_strike: HUGE } : k === 'E' ? { ...m, floor_strike: HUGE } : m]);
      const w = await world({ markets });
      [2000, 3500, 2500, 1500, 1000].forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      const v = buildEventView(w.input());
      expect(v.coverage).toEqual({ kind: 'proven' });
      // The probabilities stand; only the distribution, which has to draw the bounds, is withheld.
      expect(v.probability).toEqual({ kind: 'fair', method: 'power' });
      expect(v.markets.every((m) => m.probability !== null)).toBe(true);
      expect(v.distribution).toEqual({ kind: 'none', reason: 'bounds-unknown' });
    });

    it('gives a threshold ladder no distribution, with bounds-unknown, when a strike is not a finite number, and keeps its reference prices', async () => {
      const HUGE = '1'.padEnd(401, '0');
      const w = await world({ markets: [above('A', 70), ['B', { strike_type: 'greater', floor_strike: HUGE, cap_strike: null, yes_sub_title: 'Above huge' }]], event: { mutually_exclusive: false } });
      [7050, 3050].forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      const v = buildEventView(w.input());
      expect(v.probability).toEqual({ kind: 'reference' });
      expect(v.markets.map((m) => m.probability)).toEqual([0.705, 0.305]);
      expect(v.distribution).toEqual({ kind: 'none', reason: 'bounds-unknown' });
    });

    it("withholds them with the pricing's word when a market can't be priced, and so for the distribution", async () => {
      const w = await world();
      book(w, tickerOf('E'), liveBook([[1000, 1000]], [[1500, 1000]], { reliable: false }));
      const v = buildEventView(w.input());
      expect(v.coverage).toEqual({ kind: 'proven' });
      expect(v.probability).toEqual({ kind: 'none', reason: 'price-unusable' });
      expect(v.distribution).toEqual({ kind: 'none', reason: 'price-unusable' });
      expect(v.markets.map((m) => m.probability)).toEqual([null, null, null, null, null]);
    });

    it('gives a threshold event its reference prices as they are, and the distribution adjusted where the prices are out of order', async () => {
      const w = await world({ markets: [above('A', 70), above('B', 80), above('C', 90), above('D', 100)], event: { mutually_exclusive: false } });
      // "Above" 80 priced below "above" 90: the fit pools the two at 0.58.
      [8050, 5550, 6050, 2050].forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      const v = buildEventView(w.input());
      expect(v.coverage).toEqual({ kind: 'not-proven', reason: 'not-mutually-exclusive' });
      expect(v.probability).toEqual({ kind: 'reference' });
      expect(v.markets.map((m) => m.probability)).toEqual([0.805, 0.555, 0.605, 0.205]); // no margin removed, and not the fit's
      if (v.distribution.kind !== 'value') throw new Error('expected a distribution');
      expect(v.distribution.adjusted).toBe(true);
      // Reference prices come from no method, so the distribution names none.
      expect(v.distribution).not.toHaveProperty('method');
      const { bins } = v.distribution;
      expect(bins.map((b) => [b.lo, b.hi])).toEqual([[null, 70], [70, 80], [80, 90], [90, 100], [100, null]]);
      [0.195, 0.225, 0, 0.375, 0.205].forEach((p, i) => expect(bins[i]!.p).toBeCloseTo(p, 9));
    });

    it('leaves a threshold distribution unadjusted when the prices are in order', async () => {
      const w = await world({ markets: [above('A', 70), above('B', 80)], event: { mutually_exclusive: false } });
      [7050, 3050].forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      const v = buildEventView(w.input());
      if (v.distribution.kind !== 'value') throw new Error('expected a distribution');
      expect(v.distribution.adjusted).toBe(false);
      expect(v.distribution.bins.map((b) => b.p).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    });

    it("keeps a threshold event's other reference prices when one strike has none, and gives no distribution", async () => {
      const w = await world({ markets: [above('A', 70), above('B', 80), above('C', 90)], event: { mutually_exclusive: false } });
      [7050, 5050].forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      book(w, w.tickers[2]!, liveBook([[1000, 1000]], [[1500, 1000]], { reliable: false }));
      const v = buildEventView(w.input());
      expect(v.probability).toEqual({ kind: 'reference' });
      expect(v.markets.map((m) => m.probability)).toEqual([0.705, 0.505, null]);
      expect(v.distribution).toEqual({ kind: 'none', reason: 'price-unusable' });
    });

    it('withholds a threshold event whose read left a market out, or lists a created one that no read has', async () => {
      const w = await world({ markets: [above('A', 70), above('B', 80)], event: { mutually_exclusive: false } });
      if (w.reads.event.kind !== 'read') throw new Error('unreachable');
      const skipped: EventViewReads = { ...w.reads, event: { ...w.reads.event, value: { ...w.reads.event.value, skipped: 1 } } };
      for (const more of [{ reads: skipped }, { createdTickers: [tickerOf('Z')] }]) {
        const v = buildEventView(w.input(more));
        expect(v.probability).toEqual({ kind: 'none', reason: 'skipped-markets' });
        expect(v.distribution).toEqual({ kind: 'none', reason: 'skipped-markets' });
        expect(v.markets.map((m) => m.probability)).toEqual([null, null]);
      }
    });

    it("gives no probabilities on an event that is neither proven nor a ladder, with the proof's own word", async () => {
      const w = await world();
      const v = buildEventView(w.input({ sessionChanged: true }));
      expect(v.coverage).toEqual({ kind: 'not-proven', reason: 'session-changed' });
      expect(v.probability).toEqual({ kind: 'none', reason: 'session-changed' });
      expect(v.distribution).toEqual({ kind: 'none', reason: 'session-changed' });
      expect(v.markets.every((m) => m.probability === null)).toBe(true);
    });

    it('gives none to bracket markets of an event that is not mutually exclusive, and to a proven event whose rows are over an hour old', async () => {
      const w = await world({ event: { mutually_exclusive: false } });
      const v = buildEventView(w.input());
      expect(v.coverage).toEqual({ kind: 'not-proven', reason: 'not-mutually-exclusive' });
      expect(v.probability).toEqual({ kind: 'none', reason: 'not-mutually-exclusive' });
      const w2 = await world();
      const old = buildEventView(w2.input({ now: Math.floor(Date.now() / 1000) + 7200 }));
      // The proof is the first gate to fail on stale rows, so its word is the one given.
      expect(old.coverage).toEqual({ kind: 'not-proven', reason: 'event-or-series-unknown' });
      expect(old.probability).toEqual({ kind: 'none', reason: 'event-or-series-unknown' });
      expect(old.distribution).toEqual({ kind: 'none', reason: 'event-or-series-unknown' });
      expect(old.markets.every((m) => m.probability === null)).toBe(true);
    });

    it("gives a below ('less') threshold event its reference prices and bins, the cuts' own caps as the bins' edges", async () => {
      const below = (key: string, bound: number): (typeof E1)[number] => [key, { strike_type: 'less', floor_strike: null, cap_strike: bound, yes_sub_title: `Below ${bound}` }];
      const w = await world({ markets: [below('A', 70), below('B', 80), below('C', 90)], event: { mutually_exclusive: false } });
      [2050, 5050, 8050].forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      const v = buildEventView(w.input());
      expect(v.probability).toEqual({ kind: 'reference' });
      expect(v.markets.map((m) => m.probability)).toEqual([0.205, 0.505, 0.805]);
      expect(v.markets.map((m) => [m.strikeLo, m.strikeHi])).toEqual([[null, 70], [null, 80], [null, 90]]);
      if (v.distribution.kind !== 'value') throw new Error('expected a distribution');
      expect(v.distribution.adjusted).toBe(false);
      const { bins } = v.distribution;
      expect(bins.map((b) => [b.lo, b.hi])).toEqual([[null, 70], [70, 80], [80, 90], [90, null]]);
      [0.205, 0.3, 0.3, 0.195].forEach((p, i) => expect(bins[i]!.p).toBeCloseTo(p, 9));
    });

    it("withholds a threshold ladder with the pricing's own word when it is held back for a reason other than a skipped market", async () => {
      const w = await world({ markets: [above('A', 70), above('B', 80)], event: { mutually_exclusive: false } });
      [7050, 3050].forEach((mid, i) => book(w, w.tickers[i]!, around(mid)));
      // Rows read over an hour ago.
      const old = buildEventView(w.input({ now: Math.floor(Date.now() / 1000) + 7200 }));
      expect(old.probability).toEqual({ kind: 'none', reason: 'out-of-date' });
      expect(old.distribution).toEqual({ kind: 'none', reason: 'out-of-date' });
      expect(old.markets.map((m) => m.probability)).toEqual([null, null]);
      // A strike the hub marks unreadable: the market's payout can't be known, and that is the gate that speaks first.
      const marked = buildEventView(w.input({ infos: new Map([[tickerOf('B'), infoWithMarks(['floor_strike'])]]) }));
      expect(marked.probability).toEqual({ kind: 'none', reason: 'payout-unknown' });
      expect(marked.distribution).toEqual(marked.probability);
      expect(marked.markets.map((m) => m.probability)).toEqual([null, null]);
    });

    describe('when the pricing core throws', () => {
      it('withholds the fair probabilities with input-invalid, tells onError, and keeps the rest of the view', async () => {
        const w = await world();
        vi.mocked(fairProbabilities).mockImplementationOnce(() => {
          throw new RangeError('invented');
        });
        const onError = vi.fn();
        const v = buildEventView(w.input({ onError }));
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledWith('fair probabilities', expect.any(RangeError));
        expect(v.probability).toEqual({ kind: 'none', reason: 'input-invalid' });
        expect(v.distribution).toEqual({ kind: 'none', reason: 'input-invalid' });
        expect(v.markets.every((m) => m.probability === null)).toBe(true);
        expect(v.coverage).toEqual({ kind: 'proven' });
        expect(v.arbitrage.kind).toBe('value');
        expect(v.markets).toHaveLength(5);
      });

      it("does the same for a threshold ladder's view, and does not need an onError", async () => {
        const w = await world({ markets: [above('A', 70), above('B', 80)], event: { mutually_exclusive: false } });
        vi.mocked(thresholdView).mockImplementationOnce(() => {
          throw new RangeError('invented');
        });
        const onError = vi.fn();
        const v = buildEventView(w.input({ onError }));
        expect(onError).toHaveBeenCalledWith('threshold ladder', expect.any(RangeError));
        expect(v.probability).toEqual({ kind: 'none', reason: 'input-invalid' });
        expect(v.distribution).toEqual({ kind: 'none', reason: 'input-invalid' });
        vi.mocked(thresholdView).mockImplementationOnce(() => {
          throw new RangeError('invented');
        });
        expect(buildEventView(w.input()).probability).toEqual({ kind: 'none', reason: 'input-invalid' });
      });
    });

    it('gives a market the fair result lacks no probability (never an invented 0), and no distribution', async () => {
      const w = await world();
      const actual = await vi.importActual<typeof import('../pricing/fair')>('../pricing/fair');
      vi.mocked(fairProbabilities).mockImplementationOnce((input) => {
        const real = actual.fairProbabilities(input);
        if (real.kind !== 'value') throw new Error('expected a value');
        return { kind: 'value', value: { ...real.value, markets: real.value.markets.filter((m) => m.ticker !== tickerOf('C')) } };
      });
      const v = buildEventView(w.input());
      expect(v.probability).toEqual({ kind: 'fair', method: 'power' });
      expect(v.markets.map((m) => m.probability === null)).toEqual([false, false, true, false, false]);
      expect(v.distribution).toEqual({ kind: 'none', reason: 'not-proven' });
    });
  });

  describe("each market's own strike bounds", () => {
    it("gives a bracket event's tails and middles: null for an open end", async () => {
      const v = buildEventView((await world()).input());
      expect(v.markets.map((m) => [m.strikeLo, m.strikeHi])).toEqual([[null, 71], [71, 72], [73, 74], [75, 76], [76, null]]);
    });

    it("gives a threshold market's floor, and a below market's cap", async () => {
      const w = await world({ markets: [above('A', 70), above('B', 80)], event: { mutually_exclusive: false } });
      expect(buildEventView(w.input()).markets.map((m) => [m.strikeLo, m.strikeHi])).toEqual([[70, null], [80, null]]);
      const below: (typeof E1)[number] = ['A', { strike_type: 'less', floor_strike: null, cap_strike: 5, yes_sub_title: 'Below 5' }];
      const w2 = await world({ markets: [below], event: { mutually_exclusive: false } });
      expect(buildEventView(w2.input()).markets.map((m) => [m.strikeLo, m.strikeHi])).toEqual([[null, 5]]);
    });

    it('gives null for both when the hub marks a bound unreadable, and keeps the other markets', async () => {
      const w = await world();
      const v = buildEventView(w.input({ infos: new Map([[tickerOf('B'), infoWithMarks(['floor_strike'])]]) }));
      expect(v.markets[1]).toMatchObject({ strikeLo: null, strikeHi: null });
      expect(v.markets[2]).toMatchObject({ strikeLo: 73, strikeHi: 74 });
    });
  });

  it("takes status, last, volume and open interest from the hub over the read's", async () => {
    const w = await world();
    const t = tickerOf('A');
    w.held.set(t, { book: null, status: { status: 'inactive', result: null }, quote: { last: 4700, yesBid: null, yesAsk: null, volume: 777, openInterest: null, ts: null } });
    const row = buildEventView(w.input()).markets[0];
    expect(row).toMatchObject({ status: 'inactive', last: 4700, volume: 777, book: 'waiting' });
    expect(row?.openInterest).toBe(99_999); // the read's: the ticker hasn't said
    expect(buildEventView(w.input({ held: new Map() })).markets[0]).toMatchObject({ status: 'active', last: 4400, volume: 123_450 });
  });
});
