import type { Bar, ChartInterval } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { MAX_POINTS } from './bar-grid';
import { answeredHistory, armHistory, askedHistory, failedHistory, mergeBars, olderWindow, ownersMove, prependedCount, reloadWindow, startHistory, WHEEL_ARM_MS, type HistoryView } from './chart-history';

const NONE = { open: null, high: null, low: null, close: null };
const bar = (time: number, close = 5000): Bar => ({ time, open: 5000, high: 5100, low: 4900, close, previous: null, volume: 100, bid: NONE, ask: NONE, openInterest: 0 });

/** The start of what is held (a first read's `fromTs`), and a view near the oldest point at 15m. */
const H = 1_790_000_000; // 2026-09-21T14:13:20Z
const view = (o: Partial<HistoryView> = {}): HistoryView => ({ range: { from: 5, to: 300 }, heldFromTs: H, heldToTs: H + 360_000, interval: 15, openTs: null, nowMs: 0, ...o });
const armed = () => armHistory(startHistory('KXA|15'));

describe('history on scroll: the window asked for', () => {
  it('is the 400 bars before what is held, ending just before it, at every interval', () => {
    const from: Record<ChartInterval, number> = { 1: 1_789_976_000, 5: 1_789_880_000, 15: 1_789_640_000, 60: 1_788_560_000, 240: 1_784_240_000, 1440: 1_755_440_000 };
    for (const iv of [1, 5, 15, 60, 240, 1440] as ChartInterval[]) expect(olderWindow(armed(), view({ interval: iv })), `${iv}`).toEqual({ fromTs: from[iv], toTs: H });
    // The next one goes on from there.
    expect(olderWindow(armed(), view({ heldFromTs: 1_789_640_000 }))).toEqual({ fromTs: 1_789_280_000, toTs: 1_789_640_000 });
  });

  it('is asked only once the owner has scrolled or zoomed, with the left edge within 20 bars of the oldest point', () => {
    expect(olderWindow(startHistory('KXA|15'), view())).toBeNull(); // the first view's fit sits on the oldest point
    expect(olderWindow(armed(), view({ range: { from: 20, to: 300 } }))).toBeNull();
    expect(olderWindow(armed(), view({ range: { from: 19.5, to: 300 } }))).not.toBeNull();
    expect(olderWindow(armed(), view({ range: { from: -150, to: 100 } }))).not.toBeNull(); // scrolled past it
    expect(olderWindow(armed(), view({ range: null }))).toBeNull();
  });

  it('is never asked twice at once', () => {
    const w = olderWindow(armed(), view())!;
    const asked = askedHistory(armed(), w);
    expect(olderWindow(asked, view())).toBeNull();
    const { state, merge } = answeredHistory(asked, w, [bar(w.fromTs + 900)], null);
    expect(merge).toBe(true);
    expect(olderWindow(state, view({ heldFromTs: w.fromTs }))).toEqual({ fromTs: 1_789_280_000, toTs: 1_789_640_000 });
  });
});

describe('history on scroll: where it stops', () => {
  it('stops for good once a reply comes back empty with the open not known', () => {
    const w = olderWindow(armed(), view())!;
    const { state, merge } = answeredHistory(askedHistory(armed(), w), w, [], null);
    expect(merge).toBe(false);
    expect(state.done).toBe(true);
    expect(olderWindow(state, view({ range: { from: -300, to: 0 } }))).toBeNull();
  });

  it('with the open known, holds an empty window as quiet and goes on before it until the open', () => {
    // 1m, opened at 1_789_899_960: the window before H is quiet, the one before that has bars, and the reads stop at the open.
    const OPEN = 1_789_899_960;
    const at1m = (o: Partial<HistoryView> = {}) => view({ interval: 1, openTs: OPEN, ...o });
    const quiet = olderWindow(armed(), at1m())!;
    expect(quiet).toEqual({ fromTs: 1_789_976_000, toTs: H });
    const a = answeredHistory(askedHistory(armed(), quiet), quiet, [], OPEN);
    expect(a).toMatchObject({ merge: true, state: { done: false, pending: null } });
    const traded = olderWindow(a.state, at1m({ heldFromTs: quiet.fromTs }))!;
    expect(traded).toEqual({ fromTs: 1_789_952_000, toTs: 1_789_976_000 }); // further back, never the quiet one again
    const b = answeredHistory(askedHistory(a.state, traded), traded, [bar(1_789_960_020)], OPEN);
    expect(b).toMatchObject({ merge: true, state: { done: false } });
    // Two windows later, the last is cut at the open, and once that is held nothing more is asked, quiet or not.
    const last = olderWindow(b.state, at1m({ heldFromTs: 1_789_904_000 }))!;
    expect(last).toEqual({ fromTs: OPEN, toTs: 1_789_904_000 });
    const c = answeredHistory(askedHistory(b.state, last), last, [], OPEN);
    expect(c.merge).toBe(true);
    expect(olderWindow(c.state, at1m({ heldFromTs: OPEN, range: { from: -300, to: 0 } }))).toBeNull();
  });

  it('starts no window before the bar the market opened in, and asks nothing once that is held', () => {
    // 15m: opened at 1_789_900_123, inside its bar from 1_789_899_300.
    expect(olderWindow(armed(), view({ openTs: 1_789_900_123 }))).toEqual({ fromTs: 1_789_899_300, toTs: H });
    expect(olderWindow(armed(), view({ openTs: 1_789_900_123, heldFromTs: 1_789_899_300 }))).toBeNull();
    expect(olderWindow(armed(), view({ openTs: H + 1_000 }))).toBeNull(); // opened after what is held begins
    expect(olderWindow(armed(), view({ openTs: H + 60 }))).toEqual({ fromTs: 1_789_999_200, toTs: H }); // its bar began before that
    // 1d: opened 2026-09-01 11:30 New York, whose day bar opens at its midnight (04:00 UTC).
    expect(olderWindow(armed(), view({ interval: 1440, openTs: 1_788_276_600 }))).toEqual({ fromTs: 1_788_235_200, toTs: H });
  });

  it('stops before the grid would pass its most points', () => {
    expect(olderWindow(armed(), view({ interval: 1, heldToTs: H + (MAX_POINTS - 400) * 60 }))).not.toBeNull();
    expect(olderWindow(armed(), view({ interval: 1, heldToTs: H + (MAX_POINTS - 399) * 60 }))).toBeNull();
  });

  it('tries a failed read again after the first read\'s waits, and ignores what answers a window not pending', () => {
    const w = olderWindow(armed(), view())!;
    const first = failedHistory(askedHistory(armed(), w), w, 1_000);
    expect(first.waitMs).toBe(2_000);
    expect(olderWindow(first.state, view({ nowMs: 2_999 }))).toBeNull();
    expect(olderWindow(first.state, view({ nowMs: 3_000 }))).toEqual(w);
    expect(failedHistory(askedHistory(first.state, w), w, 3_000).waitMs).toBe(5_000);
    const other = { fromTs: 1, toTs: 2 };
    const asked = askedHistory(armed(), w);
    expect(failedHistory(asked, other, 0)).toEqual({ state: asked, waitMs: null });
    expect(answeredHistory(asked, other, [bar(1)], null)).toEqual({ state: asked, merge: false });
  });

  it('starts again for a new ticker or interval', () => {
    const w = olderWindow(armed(), view())!;
    const ended = answeredHistory(askedHistory(armed(), w), w, [], null).state;
    expect(startHistory('KXA|60')).toEqual({ key: 'KXA|60', armed: false, pending: null, done: false, failures: 0, retryAt: 0 });
    expect(ended.done).toBe(true);
    expect(olderWindow(armHistory(startHistory('KXA|60')), view({ interval: 60 }))).toEqual({ fromTs: 1_788_560_000, toTs: H });
  });
});

describe('history on scroll: the merge (lesson 1)', () => {
  it('gives whole seconds, strictly ascending, one bar per second with the reply winning, and keeps what is held outside its window', () => {
    const held = [bar(1_000, 1), bar(1_900, 2), bar(2_800, 3), bar(500, 9)]; // 500 lies inside the reply's window and is not in the reply
    const reply = [bar(1_000.7, 4), bar(100, 5), bar(Number.NaN, 6)];
    const merged = mergeBars(held, reply, { fromTs: 100, toTs: 1_000 });
    expect(merged.map((b) => [b.time, b.close])).toEqual([[100, 5], [1_000, 4], [1_900, 2], [2_800, 3]]);
    expect(held[0]!.time).toBe(1_000);
    expect(reply[0]!.time).toBe(1_000.7);
  });

  it('counts the points prepended, which the view\'s range moves by', () => {
    const t = (...times: number[]) => times.map((time) => ({ time }));
    expect(prependedCount(t(300, 400), t(100, 200, 300, 400))).toBe(2);
    expect(prependedCount(t(), t(100, 200))).toBe(0);
    expect(prependedCount(t(250), t(100, 200, 300))).toBe(0);
  });
});

describe('history on scroll: a reload and the owner\'s moves', () => {
  const lookback = { fromTs: 10_000, toTs: 34_000 };

  it('merges a reload\'s reply, keeping the start scrolled back to, while what is held reaches the lookback\'s start', () => {
    expect(reloadWindow({ fromTs: 1_000, toTs: 20_000 }, lookback)).toEqual({ span: { fromTs: 1_000, toTs: 34_000 }, restart: false });
    expect(reloadWindow({ fromTs: 1_000, toTs: 10_000 }, lookback)).toEqual({ span: { fromTs: 1_000, toTs: 34_000 }, restart: false }); // it ends where the reply starts
  });

  it('starts the bars again when what is held ends before the lookback\'s start (a stretch never read), or nothing is held', () => {
    expect(reloadWindow({ fromTs: 1_000, toTs: 9_999 }, lookback)).toEqual({ span: lookback, restart: true });
    expect(reloadWindow(null, lookback)).toEqual({ span: lookback, restart: true });
  });

  it('takes a change of the visible range for the owner\'s only during a press or just after a wheel', () => {
    expect(ownersMove(true, -Infinity, 5_000)).toBe(true);
    expect(ownersMove(false, -Infinity, 5_000)).toBe(false); // a fit, a reload or a live bar
    expect(ownersMove(false, 5_000 - WHEEL_ARM_MS, 5_000)).toBe(true);
    expect(ownersMove(false, 5_000 - WHEEL_ARM_MS - 1, 5_000)).toBe(false);
  });
});
