import type { PerpBar, PerpBarOhlc } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { askedHistory, startHistory } from '../chart/chart-history';
import { quoteLine } from '../chart/quote-lines';
import { closedBars } from '../chart/detection-model';
import { answeredPerpHistory, closedAsOf, FUNDING_FRESH_SEC, fundingWindow, latestWindow, mergedFundings, mergedPremium, mergePerpBars, NO_FUNDINGS, NO_PREMIUM, perpOwnReads, premiumWindows, QUIET_HISTORY_END_SEC, redrawFrom, toPerpPoints, withFunding, withPremium } from './perp-chart-model';
import { perpPriceSpec } from './perp-price';

const BTC = perpPriceSpec({ contractSize: 100, underlyingMultiplier: 1_000_000, tickSize: 100 })!;
const utc = (s: string): number => Date.parse(s) / 1000;
const T0 = utc('2026-06-10T14:00:00Z');
const flat = (p: number): PerpBarOhlc => ({ open: p, high: p, low: p, close: p });

/** A 1-minute bar at `t` (seconds): trades at `price` (null: none), the closing bid and ask (null: an empty side), in micro-dollars. */
function bar(t: number, price: PerpBarOhlc | null, bid: number | null, ask: number | null, volume = 100, minutes = 1): PerpBar {
  return { startMs: t * 1000, endMs: (t + minutes * 60) * 1000, price, bid: bid === null ? null : flat(bid), ask: ask === null ? null : flat(ask), volume };
}

describe('the perp chart points', () => {
  it('lays bars on the grid in the underlying’s price, a quiet slot or a bar with no trades a whitespace point', () => {
    const bars = [
      bar(T0, { open: 5_960_000, high: 5_970_000, low: 5_950_000, close: 5_965_000 }, 5_964_000, 5_966_000, 250),
      bar(T0 + 120, null, 5_961_000, null, 0), // no trades, and no ask
      bar(T0 + 180, flat(5_962_000), 0, 5_963_000), // a $0 bid is no bid
    ];
    const points = toPerpPoints(bars, 1, BTC, T0, T0 + 240);
    expect(points).toEqual([
      { time: T0, candle: { open: 59_600, high: 59_700, low: 59_500, close: 59_650 }, volume: 2.5, bid: 59_640, ask: 59_660 },
      { time: T0 + 60, volume: 0 },
      { time: T0 + 120, volume: 0, bid: 59_610 },
      { time: T0 + 180, candle: { open: 59_620, high: 59_620, low: 59_620, close: 59_620 }, volume: 1, ask: 59_630 },
    ]);
    // The quiet slot carries each side on; the bar after it with no ask stops the ask.
    expect(quoteLine(points, 'bid').map((q) => q.value ?? null)).toEqual([59_640, 59_640, 59_610, null]);
    expect(quoteLine(points, 'ask').slice(0, 2)).toEqual([{ time: T0, value: 59_660 }, { time: T0 + 60, value: 59_660, gapAfter: true }]);
  });

  it("carries each bar's open interest at its end, in whole contracts (the Open Interest indicator's)", () => {
    const points = toPerpPoints([{ ...bar(T0, flat(5_960_000), null, null), openInterest: 527_250 }, bar(T0 + 60, flat(5_960_000), null, null)], 1, BTC, T0, T0 + 120);
    expect(points.map((p) => p.openInterest)).toEqual([5272.5, undefined]);
  });

  it('marks a bar with no trade, no volume and both sides empty as a bar, so the lines stop at it rather than carry over it', () => {
    const bars = [bar(T0, flat(5_960_000), 5_959_000, 5_961_000), bar(T0 + 60, null, 0, null, 0)]; // a $0 bid is no bid
    const points = toPerpPoints(bars, 1, BTC, T0, T0 + 180);
    expect(points.slice(1)).toEqual([{ time: T0 + 60, volume: 0, bar: true }, { time: T0 + 120, volume: 0 }]);
    expect(quoteLine(points, 'bid').map((q) => q.value ?? null)).toEqual([59_590, null, null]);
    expect(quoteLine(points, 'ask')[0]).toEqual({ time: T0, value: 59_610, gapAfter: true });
  });

  it('joins two bars in one slot: the first open, the last close, both ranges, the volumes added, the later quotes', () => {
    const bars = [bar(T0 + 60, flat(5_960_000), 5_959_000, 5_961_000, 100), bar(T0 + 120, { open: 5_970_000, high: 5_990_000, low: 5_940_000, close: 5_980_000 }, 5_979_000, null, 300)];
    expect(toPerpPoints(bars, 5, BTC, T0, T0 + 300)).toEqual([{ time: T0, candle: { open: 59_600, high: 59_900, low: 59_400, close: 59_800 }, volume: 4, bid: 59_790 }]);
  });

  it('puts daily bars on New York dates, 24 hours apart across the clock change', () => {
    // Daily bars stamped end minus 24 hours, ending at New York midnight: Nov 1, 2026 is the day the clocks go back.
    const ends = ['2026-11-01T04:00:00Z', '2026-11-02T05:00:00Z', '2026-11-03T05:00:00Z'].map(utc);
    const bars = ends.map((end) => bar(end - 86_400, flat(5_960_000), null, null, 100, 1440));
    const points = toPerpPoints(bars, 1440, BTC, ends[0]! - 86_400, ends[2]!);
    expect(points.map((p) => p.time)).toEqual([utc('2026-10-31T00:00:00Z'), utc('2026-11-01T00:00:00Z'), utc('2026-11-02T00:00:00Z')]);
    expect(points.every((p) => p.candle?.close === 59_600)).toBe(true);
  });

  it('merges a read into what is held: its window replaced, the rest kept, the incoming bar winning a second', () => {
    const held = [bar(T0, flat(1), null, null), bar(T0 + 60, flat(2), null, null), bar(T0 + 120, flat(3), null, null), bar(T0 + 180, flat(4), null, null)];
    const incoming = [bar(T0 + 60, flat(20), null, null)];
    const merged = mergePerpBars(held, incoming, { fromTs: T0 + 60, toTs: T0 + 180 });
    expect(merged.map((b) => b.price?.close)).toEqual([1, 20, 4]);
    const heldTo = (toTs: number) => ({ fromTs: toTs - 400 * 300, toTs });
    expect(latestWindow(5, T0 + 0.5, heldTo(T0))).toEqual({ fromTs: T0 - 900, toTs: T0 });
    expect(latestWindow(5, T0, heldTo(T0 - 3600))).toEqual({ fromTs: T0 - 4500, toTs: T0 }); // hidden an hour: back to what is held
    expect(latestWindow(5, T0, heldTo(T0 - 397 * 300))).toEqual({ fromTs: T0 - 400 * 300, toTs: T0 }); // as far as the first read's 400 bars
    expect(latestWindow(5, T0, heldTo(T0 - 397 * 300 - 1))).toBeNull(); // further: read afresh, not a hole that looks quiet
  });

  it('after a read of the latest candles, redraws from the window’s first slot, so a late bar in the slot before last is drawn', () => {
    // Held up to T0+300; the bar of T0+180 (the slot before last) was not served yet at that read.
    const held = [bar(T0, flat(5_960_000), null, null), bar(T0 + 60, flat(5_960_000), null, null), bar(T0 + 120, flat(5_960_000), null, null), bar(T0 + 240, flat(5_960_000), null, null)];
    const prev = toPerpPoints(held, 1, BTC, T0, T0 + 300);
    const w = latestWindow(1, T0 + 330, { fromTs: T0, toTs: T0 + 300 })!;
    expect(w).toEqual({ fromTs: T0 + 120, toTs: T0 + 330 });
    const late = [bar(T0 + 120, flat(5_960_000), null, null), bar(T0 + 180, flat(5_970_000), null, null), bar(T0 + 240, flat(5_960_000), null, null)];
    const next = toPerpPoints(mergePerpBars(held, late, w), 1, BTC, T0, w.toTs);
    expect([prev[3]!.candle, next[3]!.candle?.close]).toEqual([undefined, 59_700]);
    expect(redrawFrom(prev, next, 1, 'tail')).toBe(4); // the old last point only: the late bar would be dropped
    expect(redrawFrom(prev, next, 1, { fromTs: w.fromTs })).toBe(2);
    expect(redrawFrom(prev, next, 1, { fromTs: T0 + 290 })).toBe(4); // a window inside the last slot: the tail
    expect(redrawFrom(prev, next, 1, { fromTs: T0 - 60 })).toBeNull(); // before the first point: all again
    expect(redrawFrom(prev, next, 1, 'all')).toBeNull(); // the market's numbers changed: every price moves
  });

  it('holds an empty history reply as a quiet stretch (Kalshi serves no candles while a perp is closed) until 5 days of them in a row end it', () => {
    const w = (i: number) => ({ fromTs: T0 - (i + 1) * 24_000, toTs: T0 - i * 24_000 }); // 400 one-minute bars each
    const asked = (i: number) => askedHistory(startHistory('KXTOYSHAREPERP|1'), w(i));
    expect(answeredPerpHistory(asked(0), w(0), [], 0)).toEqual({ state: { ...asked(0), pending: null }, merge: true, quietSec: 24_000 });
    // Bars start the count again; a reply to a window not pending changes nothing.
    expect(answeredPerpHistory(asked(1), w(1), [bar(T0 - 25_000, flat(1), null, null)], 200_000)).toMatchObject({ merge: true, quietSec: 0 });
    expect(answeredPerpHistory(asked(1), { fromTs: 0, toTs: 1 }, [], 200_000)).toEqual({ state: asked(1), merge: false, quietSec: 200_000 });
    // The 18th empty window in a row reaches 5 days: history ends.
    let quiet = 0;
    for (let i = 0; i < 17; i++) {
      const r = answeredPerpHistory(asked(i), w(i), [], quiet);
      expect([r.merge, r.state.done]).toEqual([true, false]);
      quiet = r.quietSec;
    }
    expect(quiet + 24_000).toBe(QUIET_HISTORY_END_SEC);
    expect(answeredPerpHistory(asked(17), w(17), [], quiet)).toEqual({ state: { ...asked(17), pending: null, done: true }, merge: false, quietSec: QUIET_HISTORY_END_SEC });
  });

  it('lets the detectors judge a bar closed only by a read asked 3 s or more after its end, however late the answer (171a)', () => {
    const points = toPerpPoints([bar(T0, flat(5_960_000), null, null), bar(T0 + 60, flat(5_961_000), null, null)], 1, BTC, T0, T0 + 120);
    // The second bar ends at T0 + 120: a read asked 2 s after brings it as Kalshi may still have had it; one asked 3 s after, as it closed.
    expect(closedBars(points, 1, closedAsOf(T0 + 122)).map((b) => b.time)).toEqual([T0]);
    expect(closedBars(points, 1, closedAsOf(T0 + 123)).map((b) => b.time)).toEqual([T0, T0 + 60]);
  });
});

describe('the funding rate on the points (decision 58)', () => {
  const H = 3600;
  const f = (sec: number, rate: string) => ({ timeMs: sec * 1000, rate });

  it("gives each point the rate of the last funding at or before its time, in percent; none before the first, or for a rate not a number", () => {
    const points = [0, 1, 8, 9, 16].map((h) => ({ time: h * H, volume: 0 }));
    const out = withFunding(points, [f(H, '0.00015'), f(8 * H, '-0.0001'), f(16 * H, 'x')]);
    expect(out.map((p) => p.funding)).toEqual([undefined, 0.015, -0.01, -0.01, undefined]);
    expect(withFunding(points, [])).toBe(points);
  });

  it('reads the bars span first, then older ones as the bars reach back, and the latest every five minutes from an hour before', () => {
    const now = 1_000_000;
    expect(fundingWindow(NO_FUNDINGS, now - 86_400, now)).toEqual({ fromTs: now - 86_400, toTs: now });
    expect(fundingWindow(NO_FUNDINGS, now - 500 * 86_400, now)).toEqual({ fromTs: now - 400 * 86_400, toTs: now }); // the most one read spans
    const held = mergedFundings(NO_FUNDINGS, { fromTs: now - 86_400, toTs: now }, [f(now - 3 * H, '0.0001')]);
    expect(held).toEqual({ fromTs: now - 86_400, toTs: now, list: [f(now - 3 * H, '0.0001')] });
    expect(fundingWindow(held, now - 86_400, now + 60)).toBeNull();
    expect(fundingWindow(held, now - 2 * 86_400, now + 60)).toEqual({ fromTs: now - 2 * 86_400, toTs: now - 86_400 });
    expect(fundingWindow(held, now - 86_400, now + FUNDING_FRESH_SEC)).toEqual({ fromTs: now - H, toTs: now + FUNDING_FRESH_SEC });
    // A funding read again replaces the one held; the span grows; oldest first.
    const more = mergedFundings(held, { fromTs: now - H, toTs: now + 600 }, [f(now - 3 * H, '0.0002'), f(now + 300, '0.0003')]);
    expect(more).toEqual({ fromTs: now - 86_400, toTs: now + 600, list: [f(now - 3 * H, '0.0002'), f(now + 300, '0.0003')] });
  });
});

describe('the premium index on the points (decision 58, 184a)', () => {
  const m = (sec: number, value: string) => ({ timeMs: sec * 1000, value });

  it("gives each bar its last minute's within its slot, in percent, on 1m and 5m only", () => {
    const points = [0, 300, 600].map((time) => ({ time, volume: 0 }));
    const minutes = [m(0, '0.0001'), m(240, '0.0003'), m(660, 'x')];
    expect(withPremium(points, minutes, 5).map((p) => p.premium)).toEqual([0.03, undefined, undefined]);
    expect(withPremium(points, minutes, 15)).toBe(points);
    expect(withPremium([{ time: 240, volume: 0 }], minutes, 1)[0]!.premium).toBe(0.03);
  });

  it('reads the last 6 hours an hour a read, then from the minute before what is held ends; all again after more than an hour', () => {
    const now = 100_000;
    const first = premiumWindows(NO_PREMIUM, now);
    expect(first).toHaveLength(6);
    expect([first[0], first[5]]).toEqual([{ fromTs: now - 6 * 3600, toTs: now - 5 * 3600 }, { fromTs: now - 3600, toTs: now }]);
    const held = mergedPremium(NO_PREMIUM, now, [m(now - 7 * 3600, '1'), m(now - 120, '2')]);
    expect(held).toEqual({ toTs: now, list: [m(now - 120, '2')] }); // older than 6 hours let go
    expect(premiumWindows(held, now + 30)).toEqual([{ fromTs: Math.floor(now / 60) * 60 - 60, toTs: now + 30 }]);
    expect(premiumWindows(held, now)).toEqual([]);
    expect(premiumWindows(held, now + 3601)).toHaveLength(6);
    // 59 minutes 20 s on: one read from the minute before what is held would pass the hour (the core refuses it): all six again.
    expect(premiumWindows(held, now + 3560)).toHaveLength(6);
    expect(premiumWindows(held, now + 3500)).toEqual([{ fromTs: Math.floor(now / 60) * 60 - 60, toTs: now + 3500 }]);
    expect(mergedPremium(held, now + 60, [m(now - 120, '5')]).list).toEqual([m(now - 120, '5')]);
  });
});

describe("the perp's own series read (decision 58: the batched review of steps 5 to 7)", () => {
  it('reads the fundings for the indicator or an alert on it, the premium for the indicator on 1m or 5m or an alert at one of those', () => {
    const none: { kind: string; interval: 1 | 5 | 15 }[] = [];
    expect(perpOwnReads([{ kind: 'funding' }], 60, none)).toEqual({ funding: true, premium: false });
    expect(perpOwnReads([], 60, [{ kind: 'funding', interval: 60 }])).toEqual({ funding: true, premium: false });
    expect([perpOwnReads([{ kind: 'premium' }], 5, none).premium, perpOwnReads([{ kind: 'premium' }], 15, none).premium]).toEqual([true, false]);
    // An alert on the premium at 1m reads it whatever the chart shows; one at 15m can't be drawn, so reads nothing.
    expect([perpOwnReads([], 60, [{ kind: 'premium', interval: 1 }]).premium, perpOwnReads([], 1, [{ kind: 'premium', interval: 15 }]).premium]).toEqual([true, false]);
    expect(perpOwnReads([{ kind: 'sma' }], 1, [{ kind: 'rsi', interval: 1 }])).toEqual({ funding: false, premium: false });
  });
});

