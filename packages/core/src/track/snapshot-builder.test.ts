import type { TrackSnapshot } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { NOW } from '../pricing/pricing-test-support';
import { buildEventView, DEFAULT_VALUE_SETTINGS, NO_KEY_ACCOUNT } from '../events/event-rows';
import { E1, EVENT, eventRaw, liveBook, RESOLUTIONS, SERIES, tickerOf } from '../events/fixtures';
import { askOf, bidOf } from '../events/ladder-reads';
import { NO_LIVE, type HeldLive } from '../events/live-pricing';
import { series } from '../kalshi/fixtures';
import { parseEventWithMarkets } from '../kalshi/parse';
import { fairProbabilities, type FairMethod } from '../pricing/fair';
import type { EventViewReads, PastResults } from '../pricing/reads';
import { thresholdView } from '../pricing/threshold';
import { arbitrage } from '../pricing/value';
import { buildSnapshot, notObservedSnapshot, type SnapshotContext, type SuccessfulEventRead } from './snapshot-builder';
import { parseTrackSnapshot } from './snapshot-format';

// SYNTHETIC data only.

// The two pricing entry points pass straight through to the real ones, so every test runs the real core; the tests of the throwing
// path swap in one call that throws (the core only throws on a programming error, so no input can make it), as event-rows.test.ts does.
vi.mock('../pricing/fair', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pricing/fair')>();
  return { ...actual, fairProbabilities: vi.fn(actual.fairProbabilities) };
});
vi.mock('../pricing/threshold', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pricing/threshold')>();
  return { ...actual, thresholdView: vi.fn(actual.thresholdView) };
});
vi.mock('../pricing/value', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pricing/value')>();
  return { ...actual, arbitrage: vi.fn(actual.arbitrage) };
});

const CLOSE = NOW + 30;

type Raw = Record<string, unknown>;
type Entry = [string, Raw];

const dollars = (units: number): string => (units / 10_000).toFixed(4);

/** A market's quotes as Kalshi's text: a bid and an ask, both in $0.0001 units. */
const quote = (bid: number, ask: number, last?: number): Raw => ({
  yes_bid_dollars: dollars(bid),
  yes_ask_dollars: dollars(ask),
  ...(last === undefined ? {} : { last_price_dollars: dollars(last) }),
});

/** A book whose mid is `mid` (a 2 cent spread), in price units. */
const around = (mid: number): Raw => quote(mid - 100, mid + 100);

const above = (key: string, bound: number): Entry => [key, { strike_type: 'greater', floor_strike: bound, cap_strike: null, yes_sub_title: `Above ${bound}` }];

/** E1's five markets with a quote on each, in the order of `E1`. */
const e1With = (quotes: Raw[]): Entry[] => E1.map(([k, m], i): Entry => [k, { ...m, ...quotes[i] }]);

/** Mids of 20, 35, 25, 15 and 10 cents: a book of 105%, so the margin comes off every market. */
const E1_QUOTES = [2000, 3500, 2500, 1500, 1000].map(around);

/** A two-strike threshold ladder (above 70, above 80) with mids of 70.5 and 30.5 cents. */
const thresholdEntries = (): Entry[] => [above('A', 70), above('B', 80)].map(([k, m], i): Entry => [k, { ...m, ...around(i === 0 ? 7050 : 3050) }]);

/** Ten settled events on the grid of 1, as `readPastResults` would return them. */
const PAST: PastResults = {
  seriesTicker: SERIES,
  live: {
    kind: 'read',
    markets: Array.from({ length: 12 }, (_, e) => ({ ticker: `${SERIES}-P${e}-M`, eventTicker: `${SERIES}-P${e}`, result: 'yes', expirationValue: '72' })),
    skipped: 0,
  },
  historical: { kind: 'not-made' },
};

const INPUTS = { resolutions: RESOLUTIONS, pastResults: PAST };

/** The reads of an event, as `readEventView` returns them: all four parts read at NOW. */
function readOf(markets: Entry[], event: Raw = {}): SuccessfulEventRead {
  const at = { readAt: NOW, requestedAtMs: NOW * 1000 - 400 };
  const reads: EventViewReads = {
    event: { kind: 'read', value: parseEventWithMarkets(eventRaw(markets, event)), ...at },
    series: { kind: 'read', value: series({ ticker: SERIES }), ...at },
    seriesFeeChanges: null,
    eventFeeChanges: null,
  };
  return reads as SuccessfulEventRead;
}

/** The read's own request time is `NOW * 1000 - 400` (see `readOf`); the context's differs on purpose, so a test can tell which one a snapshot took. */
const CTX_REQUESTED_AT_MS = NOW * 1000 - 250;
const ctx: SnapshotContext = { eventTicker: EVENT, seriesTicker: SERIES, horizonSec: 30, closeTs: CLOSE, takenTs: NOW, requestedAtMs: CTX_REQUESTED_AT_MS };

/** What the event grid gives for the same read, with held books of the given bid and ask per market (in the read's order) and no last trade. */
function gridOf(read: SuccessfulEventRead, books: Array<[number, number]>, method: FairMethod = 'power') {
  const held = new Map<string, HeldLive>(
    read.event.value.markets.map((m, i) => [m.ticker, { ...NO_LIVE, book: liveBook([[books[i]![0], 0]], [[books[i]![1], 0]]) }]),
  );
  return buildEventView({
    eventTicker: EVENT,
    state: 'ready',
    reads: read,
    held,
    infos: new Map(),
    flows: new Map(),
    flowWindowSec: 0,
    feeUpdates: [],
    resolutions: RESOLUTIONS,
    pastResults: PAST,
    createdTickers: [],
    sessionChanged: false,
    method,
    owner: { state: 'ready', method, values: new Map() },
    valueSettings: DEFAULT_VALUE_SETTINGS,
    settingsRead: true,
    account: NO_KEY_ACCOUNT,
    now: NOW,
  });
}

describe('a proven bracket event', () => {
  const snap = () => buildSnapshot(readOf(e1With(E1_QUOTES)), ctx, INPUTS);

  it('records its proof, the power method, the fair probabilities, and one ascending bin per market', () => {
    const s = snap();
    expect(s).toMatchObject({
      v: 1,
      eventTicker: EVENT,
      seriesTicker: SERIES,
      horizonSec: 30,
      closeTs: CLOSE,
      takenTs: NOW,
      observed: true,
      notObservedReason: null,
      proof: { kind: 'proven' },
      method: 'power',
    });
    const ps = s.markets.map((m) => m.probability);
    expect(ps.every((p) => p !== null)).toBe(true);
    expect(ps.reduce((sum, p) => sum! + p!, 0)).toBeCloseTo(1, 9);
    // A book of 105%: the margin comes off, so the favourite sits just under its 35 cent mid and the longshot well under its 10.
    expect(ps[1]!).toBeGreaterThan(0.3);
    expect(ps[1]!).toBeLessThan(0.35);
    expect(ps[4]!).toBeLessThan(0.1);
    expect(s.distribution).toHaveLength(5);
    expect(s.distribution!.map((b) => [b.lo, b.hi])).toEqual([[null, 71], [71, 72], [73, 74], [75, 76], [76, null]]);
    expect(s.distribution!.map((b) => b.p)).toEqual(ps);
  });

  it("takes the request time from the context, not from the read's own (the two differ here)", () => {
    expect(snap().requestedAtMs).toBe(CTX_REQUESTED_AT_MS);
    expect(readOf(e1With(E1_QUOTES)).event.requestedAtMs).not.toBe(CTX_REQUESTED_AT_MS);
  });

  it("records each market's ticker, strike bounds and YES bid and ask, in the read's order", () => {
    const s = snap();
    expect(s.markets.map((m) => m.ticker)).toEqual(E1.map(([k]) => tickerOf(k)));
    expect(s.markets.map((m) => [m.strikeLo, m.strikeHi])).toEqual([[null, 71], [71, 72], [73, 74], [75, 76], [76, null]]);
    expect(s.markets.map((m) => [m.yesBid, m.yesAsk])).toEqual([[1900, 2100], [3400, 3600], [2400, 2600], [1400, 1600], [900, 1100]]);
  });

  it('gives the same probabilities as the event grid for the same prices (one set of rules, not two)', () => {
    const grid = gridOf(readOf(e1With(E1_QUOTES)), [2000, 3500, 2500, 1500, 1000].map((mid): [number, number] => [mid - 100, mid + 100]));
    expect(grid.probability).toEqual({ kind: 'fair', method: 'power' });
    expect(snap().markets.map((m) => m.probability)).toEqual(grid.markets.map((m) => m.probability));
  });

  it('is JSON that reads back the same, so the database row and the file line can hold it', () => {
    const s = snap();
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  });

  it('carries no value figures, the expected value and Kelly of the grid, nor any account', () => {
    const s = snap();
    expect(Object.keys(s.markets[0]!).sort()).toEqual(['probability', 'strikeHi', 'strikeLo', 'ticker', 'yesAsk', 'yesBid']);
    expect(Object.keys(s).sort()).not.toContain('account');
    expect(JSON.stringify(s)).not.toMatch(/kelly|"ev"|bankroll/);
  });
});

describe("a method the owner chose for the event in the grid", () => {
  it('never reaches a snapshot: it always uses power, which differs from the grid by another method', () => {
    const read = readOf(e1With(E1_QUOTES));
    const books = [2000, 3500, 2500, 1500, 1000].map((mid): [number, number] => [mid - 100, mid + 100]);
    const before = vi.mocked(fairProbabilities).mock.calls.length;
    const s = buildSnapshot(read, ctx, INPUTS);
    const asked = vi.mocked(fairProbabilities).mock.calls.slice(before).map(([input]) => input.method);
    const power = gridOf(read, books, 'power');
    const other = gridOf(read, books, 'multiplicative');
    // The grid by another method really does show other numbers, so the assertions below can tell the two apart.
    expect(other.markets.map((m) => m.probability)).not.toEqual(power.markets.map((m) => m.probability));
    expect(s.method).toBe('power');
    expect(s.markets.map((m) => m.probability)).toEqual(power.markets.map((m) => m.probability));
    expect(asked).toEqual(['power']);
  });
});

describe('every kind of snapshot survives the stored form', () => {
  const kinds: Array<[string, () => TrackSnapshot]> = [
    ['power', () => buildSnapshot(readOf(e1With(E1_QUOTES)), ctx, INPUTS)],
    ['reference', () => buildSnapshot(readOf(thresholdEntries(), { mutually_exclusive: false }), ctx, INPUTS)],
    ['quotes', () => buildSnapshot(readOf(e1With(E1_QUOTES), { mutually_exclusive: false }), ctx, INPUTS)],
    ['not observed', () => notObservedSnapshot({ eventTicker: EVENT, seriesTicker: SERIES, horizonSec: 300, closeTs: CLOSE, takenTs: NOW, reason: 'read-failed' })],
  ];

  it.each(kinds)("%s reads back deep-equal through JSON and the format's parser", (_name, make) => {
    const s = make();
    expect(parseTrackSnapshot(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });

  it('the first three kinds are the three methods, so the cases above cover each', () => {
    expect(kinds.slice(0, 3).map(([, make]) => make().method)).toEqual(['power', 'reference', 'quotes']);
  });
});

describe('a threshold event', () => {
  it("records its reference prices as they are (no margin removed), the threshold bins, and the proof's word", () => {
    const s = buildSnapshot(readOf(thresholdEntries(), { mutually_exclusive: false }), ctx, INPUTS);
    expect(s.method).toBe('reference');
    expect(s.proof).toEqual({ kind: 'not-proven', reason: 'not-mutually-exclusive' });
    expect(s.markets.map((m) => m.probability)).toEqual([0.705, 0.305]);
    expect(s.markets.map((m) => [m.strikeLo, m.strikeHi])).toEqual([[70, null], [80, null]]);
    expect(s.distribution!.map((b) => [b.lo, b.hi])).toEqual([[null, 70], [70, 80], [80, null]]);
    expect(s.distribution!.reduce((sum, b) => sum + b.p, 0)).toBeCloseTo(1, 9);
  });

  it('gives the same reference prices and bins as the event grid for the same books (one set of rules, not two)', () => {
    const read = readOf(thresholdEntries(), { mutually_exclusive: false });
    const grid = gridOf(read, [[6950, 7150], [2950, 3150]]);
    expect(grid.probability).toEqual({ kind: 'reference' });
    expect(grid.distribution.kind).toBe('value');
    const s = buildSnapshot(read, ctx, INPUTS);
    expect(s.markets.map((m) => m.probability)).toEqual(grid.markets.map((m) => m.probability));
    expect(s.distribution).toEqual(grid.distribution.kind === 'value' ? grid.distribution.bins : null);
  });

  it('keeps the ladder it can price and gives no distribution when one strike has no price', () => {
    const entries: Entry[] = [above('A', 70), above('B', 80), above('C', 90)].map(([k, m], i): Entry => [k, { ...m, ...(i === 2 ? quote(0, 10_000) : around(i === 0 ? 7050 : 5050)) }]);
    const s = buildSnapshot(readOf(entries, { mutually_exclusive: false }), ctx, INPUTS);
    expect(s.method).toBe('reference');
    expect(s.markets.map((m) => m.probability)).toEqual([0.705, 0.505, null]);
    expect(s.distribution).toBeNull();
  });
});

describe('an event that is neither proven nor a ladder', () => {
  it('records the quotes alone, with no probabilities and no distribution, and the proof says why', () => {
    const s = buildSnapshot(readOf(e1With(E1_QUOTES), { mutually_exclusive: false }), ctx, INPUTS);
    expect(s).toMatchObject({ observed: true, method: 'quotes', distribution: null, proof: { kind: 'not-proven', reason: 'not-mutually-exclusive' } });
    expect(s.markets.map((m) => m.probability)).toEqual([null, null, null, null, null]);
    expect(s.markets.map((m) => [m.yesBid, m.yesAsk])).toEqual([[1900, 2100], [3400, 3600], [2400, 2600], [1400, 1600], [900, 1100]]);
  });

  it("says the proof's own reason when the series' past results weren't read, and still records the quotes", () => {
    const s = buildSnapshot(readOf(e1With(E1_QUOTES)), ctx, { ...INPUTS, pastResults: null });
    expect(s.proof).toEqual({ kind: 'not-proven', reason: 'past-results' });
    expect(s.method).toBe('quotes');
    expect(s.markets[1]).toMatchObject({ yesBid: 3400, yesAsk: 3600, probability: null });
  });

  it('is not proven when the series row was not read', () => {
    const read: SuccessfulEventRead = { ...readOf(e1With(E1_QUOTES)), series: { kind: 'failed', status: 503, failedAt: NOW } };
    const s = buildSnapshot(read, ctx, INPUTS);
    expect(s.proof).toEqual({ kind: 'not-proven', reason: 'event-or-series-unknown' });
    expect(s.method).toBe('quotes');
    expect(s.distribution).toBeNull();
  });
});

describe("Kalshi's placeholders for an empty side", () => {
  it('reads a $0 bid, and a $1 or $0 ask, as an empty side (null), and keeps a real price on the other side', () => {
    const entries = e1With([quote(0, 10_000), quote(0, 500), quote(2400, 0), quote(1400, 1600), quote(900, 1100)]);
    const s = buildSnapshot(readOf(entries, { mutually_exclusive: false }), ctx, INPUTS);
    expect(s.markets.map((m) => [m.yesBid, m.yesAsk])).toEqual([[null, null], [null, 500], [2400, null], [1400, 1600], [900, 1100]]);
  });

  it('shares the ladder\'s rule for an empty side: the same answer for every edge of a bid and of an ask', () => {
    // The snapshot's markets take their sides from `bidOf` and `askOf` of the ladder (one rule, imported); this pins
    // that the recorded sides agree with them on each edge, so a later change of either is seen here.
    const edges = [0, 1, 500, 9999, 10_000, 10_001];
    const entries = edges.map((e, i): Entry => [String.fromCharCode(65 + i), { ...E1[0]![1], ...quote(e, e) }]);
    const s = buildSnapshot(readOf(entries, { mutually_exclusive: false }), ctx, INPUTS);
    expect(s.markets.map((m) => m.yesBid)).toEqual(edges.map((e) => bidOf(e)));
    expect(s.markets.map((m) => m.yesAsk)).toEqual(edges.map((e) => askOf(e)));
    // And the rule itself, so the two can't both drift: a $0 side is empty, a $1 or higher ask is empty, a null stays null.
    expect(edges.map((e) => bidOf(e))).toEqual([null, 1, 500, 9999, 10_000, 10_001]);
    expect(edges.map((e) => askOf(e))).toEqual([null, 1, 500, 9999, null, null]);
    expect([bidOf(null), askOf(null)]).toEqual([null, null]);
  });

  it('leaves a placeholder side out of the pricing too: a $0 bid and a 5 cent ask is a 2.5 cent mid, not a bid of $0', () => {
    // Both sides of the two-market ladder price from the read's quotes alone, so the first strike's reference is the mid of 0 and 500.
    const entries: Entry[] = [above('A', 70), above('B', 80)].map(([k, m], i): Entry => [k, { ...m, ...(i === 0 ? quote(0, 500) : around(3050)) }]);
    const s = buildSnapshot(readOf(entries, { mutually_exclusive: false }), ctx, INPUTS);
    expect(s.markets[0]).toMatchObject({ yesBid: null, yesAsk: 500, probability: 0.025 });
  });
});

describe('where the pricing withholds a value', () => {
  it("keeps the proof, falls back to the quotes method with no distribution, and records every market's quotes", () => {
    // E is an empty book: no reference price, so the proven event's fair probabilities are withheld as a whole.
    const entries = e1With([...E1_QUOTES.slice(0, 4), quote(0, 10_000)]);
    const s = buildSnapshot(readOf(entries), ctx, INPUTS);
    expect(s.proof).toEqual({ kind: 'proven' });
    expect(s.method).toBe('quotes');
    expect(s.distribution).toBeNull();
    expect(s.markets.map((m) => m.probability)).toEqual([null, null, null, null, null]);
    expect(s.markets.map((m) => [m.yesBid, m.yesAsk])).toEqual([[1900, 2100], [3400, 3600], [2400, 2600], [1400, 1600], [null, null]]);
  });

  it('withholds when a market is not active', () => {
    const paused = buildSnapshot(readOf(e1With(E1_QUOTES).map(([k, m]): Entry => [k, k === 'C' ? { ...m, status: 'inactive' } : m])), ctx, INPUTS);
    expect(paused).toMatchObject({ proof: { kind: 'proven' }, method: 'quotes', distribution: null });
  });

  it('records null probabilities for a market that has not opened yet (status initialized)', () => {
    // Before opening Kalshi shows the empty-book placeholders, and the market is not tradable, so nothing can be priced.
    const entries = e1With(E1_QUOTES).map(([k, m]): Entry => [k, k === 'E' ? { ...m, status: 'initialized', ...quote(0, 10_000) } : m]);
    const s = buildSnapshot(readOf(entries), ctx, INPUTS);
    expect(s).toMatchObject({ method: 'quotes', distribution: null });
    expect(s.markets.map((m) => m.probability)).toEqual([null, null, null, null, null]);
    expect(s.markets[4]).toMatchObject({ yesBid: null, yesAsk: null });
  });

  it("never prices a wide spread from the read's last trade, as the grid takes its last trade from the feed only", () => {
    // 1 cent bid, 20 cent ask: wider than the threshold, so only a last trade could give a price. The read's last trade of 10 cents lies
    // between the two and would have priced it under an earlier rule; now it is ignored, so the proven event's probabilities are withheld.
    const entries = e1With([...E1_QUOTES.slice(0, 4), quote(100, 2000, 1000)]);
    const s = buildSnapshot(readOf(entries), ctx, INPUTS);
    expect(s).toMatchObject({ proof: { kind: 'proven' }, method: 'quotes', distribution: null });
    expect(s.markets.map((m) => m.probability)).toEqual([null, null, null, null, null]);
    expect(s.markets[4]).toMatchObject({ yesBid: 100, yesAsk: 2000 });
    // The grid, given the same books and no feed trade, agrees.
    const grid = gridOf(readOf(entries), [[1900, 2100], [3400, 3600], [2400, 2600], [1400, 1600], [100, 2000]]);
    expect(grid.markets.map((m) => m.probability)).toEqual(s.markets.map((m) => m.probability));
  });

  it('withholds a proven event whose rows are more than an hour older than the snapshot', () => {
    const s = buildSnapshot(readOf(e1With(E1_QUOTES)), { ...ctx, takenTs: NOW + 7200 }, INPUTS);
    expect(s.proof).toEqual({ kind: 'not-proven', reason: 'event-or-series-unknown' });
    expect(s.method).toBe('quotes');
  });
});

describe('when the pricing core throws', () => {
  it('fails the snapshot for the fair probabilities, instead of recording a quotes snapshot that looks normal', () => {
    vi.mocked(fairProbabilities).mockImplementationOnce(() => {
      throw new RangeError('invented');
    });
    expect(() => buildSnapshot(readOf(e1With(E1_QUOTES)), ctx, INPUTS)).toThrow(RangeError);
  });

  it("fails the snapshot for a threshold ladder's view too", () => {
    vi.mocked(thresholdView).mockImplementationOnce(() => {
      throw new RangeError('invented');
    });
    expect(() => buildSnapshot(readOf(thresholdEntries(), { mutually_exclusive: false }), ctx, INPUTS)).toThrow(RangeError);
  });

  it("does not fail the snapshot for the arbitrage flag's error, which the snapshot never records", () => {
    vi.mocked(arbitrage).mockImplementationOnce(() => {
      throw new RangeError('invented');
    });
    const s = buildSnapshot(readOf(e1With(E1_QUOTES)), ctx, INPUTS);
    // the probabilities are still there: only the flag, which the snapshot leaves out, was lost
    expect(s.method).toBe('power');
    expect(vi.mocked(arbitrage)).toHaveBeenCalled();
  });

  it('builds again once the pricing works, so a retry takes the snapshot', () => {
    vi.mocked(fairProbabilities).mockImplementationOnce(() => {
      throw new RangeError('invented');
    });
    expect(() => buildSnapshot(readOf(e1With(E1_QUOTES)), ctx, INPUTS)).toThrow();
    expect(buildSnapshot(readOf(e1With(E1_QUOTES)), ctx, INPUTS).method).toBe('power');
  });
});

describe('a snapshot that was not observed', () => {
  it.each(['closed', 'read-failed'] as const)('says why (%s), and holds nothing else', (reason) => {
    const s = notObservedSnapshot({ eventTicker: EVENT, seriesTicker: SERIES, horizonSec: 300, closeTs: CLOSE, takenTs: NOW, reason });
    expect(s).toEqual({
      v: 1,
      eventTicker: EVENT,
      seriesTicker: SERIES,
      horizonSec: 300,
      closeTs: CLOSE,
      takenTs: NOW,
      requestedAtMs: null,
      observed: false,
      notObservedReason: reason,
      proof: null,
      method: null,
      markets: [],
      distribution: null,
    });
  });
});
