import { describe, expect, it, vi } from 'vitest';
import { SyntheticKalshi } from '../kalshi/synthetic';
import { SyntheticKalshiWs } from './synthetic-ws';

/**
 * The fake feed's random walk, driven directly (no server, no sockets) on an injected clock and an injected REST fake: its live
 * bar joins the REST history, its open interest follows the REST count, and its quote follows the REST spread.
 */

const BUSY = 'KXSYNBUSY-TODAY-T45';
const START_S = Date.UTC(2026, 10, 15, 12) / 1000;

interface Said {
  last?: number;
  bid?: number;
  ask?: number;
  volume?: number;
  openInterest?: number;
}

function setup(startSeconds = START_S, restOverride?: unknown) {
  const clock = { ms: startSeconds * 1000 };
  const rest = (restOverride ?? new SyntheticKalshi({ now: () => Math.floor(clock.ms / 1000) })) as SyntheticKalshi;
  const ws = new SyntheticKalshiWs({ now: () => clock.ms, rest });
  const said: Said[] = [];
  vi.spyOn(ws, 'pushTicker').mockImplementation((_t, f) => void said.push(f));
  const deltas = vi.spyOn(ws, 'pushDelta');
  const priv = ws as unknown as { walk(t: string): void; walkBook(t: string): void; book(t: string): { yes: Map<number, number>; no: Map<number, number> } };
  return {
    clock,
    rest,
    ws,
    said,
    deltas,
    walk: (t: string) => priv.walk(t),
    walkBook: (t: string) => priv.walkBook(t),
    book: (t: string) => priv.book(t),
    nowS: () => Math.floor(clock.ms / 1000),
  };
}

/**
 * The first time (stepping half an hour from the start) at which `pred` holds for the REST fake as built on that moment's UTC date
 * (its day anchor is that midnight). The fake is deterministic, so a test can find its own moment.
 */
function findTime(pred: (rest: SyntheticKalshi, t: number) => boolean): number {
  const rests = new Map<number, SyntheticKalshi>();
  for (let t = START_S; t < START_S + 120 * 86_400; t += 1800) {
    const date = Math.floor(t / 86_400) * 86_400;
    let rest = rests.get(date);
    if (!rest) rests.set(date, (rest = new SyntheticKalshi({ now: () => date })));
    if (pred(rest, t)) return t;
  }
  throw new Error('no such moment in 120 days');
}

describe('the walk joins the REST history', () => {
  it('starts within a cent of the last REST price, including a market past 90 percent', () => {
    const high = findTime((r, t) => (r.walkStart(BUSY, t)?.last ?? 0) > 9000);
    for (const [ticker, at] of [
      [BUSY, high],
      [BUSY, START_S],
      ['KXSYNBUSY-TODAY-T65', START_S],
      ['KXSYNQUIET-WEEK-T10', START_S],
    ] as const) {
      const t = setup(at);
      const start = t.rest.walkStart(ticker, t.nowS())!;
      t.walk(ticker);
      expect(Math.abs(t.said[0]!.last! - start.last)).toBeLessThanOrEqual(100);
    }
    const t = setup(high);
    expect(t.rest.walkStart(BUSY, t.nowS())!.last).toBeGreaterThan(9000);
  });

  it('centres the book on that price, dropping levels outside 1 to 99 cents but keeping the best on each side', () => {
    const high = findTime((r, tt) => (r.walkStart(BUSY, tt)?.last ?? 0) > 9500);
    const t = setup(high);
    const book = t.book(BUSY);
    const start = t.rest.walkStart(BUSY, t.nowS())!;
    for (const price of [...book.yes.keys(), ...book.no.keys()]) {
      expect(price).toBeGreaterThanOrEqual(100);
      expect(price).toBeLessThanOrEqual(9900);
    }
    expect(book.yes.size).toBeGreaterThanOrEqual(1);
    expect(book.no.size).toBeGreaterThanOrEqual(1);
    const bid = Math.max(...book.yes.keys());
    expect(Math.abs(bid - start.last)).toBeLessThanOrEqual(300);
  });

  it('keeps every print inside 1 to 99 cents and within 5 cents of the start', () => {
    const t = setup();
    const start = t.rest.walkStart(BUSY, t.nowS())!;
    for (let i = 0; i < 200; i++) t.walk(BUSY);
    for (const s of t.said) {
      expect(s.last!).toBeGreaterThanOrEqual(100);
      expect(s.last!).toBeLessThanOrEqual(9900);
      expect(Math.abs(s.last! - start.last)).toBeLessThanOrEqual(500);
    }
  });
});

describe('the open interest follows the REST count', () => {
  it('starts at or above it, never falls over 50 ticks, moves on most of them and stays within 100 contracts', () => {
    for (const ticker of [BUSY, 'KXSYNQUIET-WEEK-T10']) {
      const t = setup();
      const first = t.rest.openInterestNow(ticker, t.nowS())!;
      const seen: number[] = [];
      for (let i = 0; i < 50; i++) {
        t.walk(ticker);
        seen.push(t.said[i]!.openInterest!);
        const rest = t.rest.openInterestNow(ticker, t.nowS())!;
        expect(seen[i]!).toBeGreaterThanOrEqual(rest);
        expect(seen[i]! - rest).toBeLessThanOrEqual(10_000);
        t.clock.ms += 400;
      }
      expect(seen[0]!).toBeGreaterThanOrEqual(first);
      let moves = 0;
      for (let i = 1; i < seen.length; i++) {
        expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]!);
        if (seen[i]! - seen[i - 1]! >= 1) moves++;
      }
      expect(moves).toBeGreaterThanOrEqual(40);
    }
  });

  it('over an hour of a quiet market it keeps moving and stays within 100 contracts of the REST count', () => {
    const t = setup();
    for (let i = 0; i < 9000; i++) {
      t.walk('KXSYNQUIET-WEEK-T10');
      t.clock.ms += 400;
    }
    const rest = t.rest.openInterestNow('KXSYNQUIET-WEEK-T10', t.nowS())!;
    const last = t.said.at(-1)!.openInterest!;
    expect(last).toBeGreaterThanOrEqual(rest);
    expect(last - rest).toBeLessThanOrEqual(10_000);
    // Still moving at the end (a short lead stalled the line): the last 50 ticks each move it.
    const tail = t.said.slice(-50).map((s) => s.openInterest!);
    expect(tail.every((v, i) => i === 0 || v > tail[i - 1]!)).toBe(true);
  });

  it('says a volume that never falls and starts from the REST count of what has traded', () => {
    const t = setup();
    const start = t.rest.walkStart(BUSY, t.nowS())!;
    for (let i = 0; i < 20; i++) t.walk(BUSY);
    expect(t.said[0]!.volume!).toBeGreaterThanOrEqual(start.volume);
    for (let i = 1; i < t.said.length; i++) expect(t.said[i]!.volume!).toBeGreaterThan(t.said[i - 1]!.volume!);
  });
});

describe('the live quote follows the REST spread', () => {
  it('has bid below ask within 1 to 99 cents, a spread equal to the REST quote\'s for the minute, and no mirror of itself', () => {
    for (const ticker of [BUSY, 'KXSYNBUSY-TODAY-T65', 'KXSYNQUIET-WEEK-T20']) {
      const t = setup();
      const spreads = new Set<number>();
      for (let minute = 0; minute < 12; minute++) {
        t.walk(ticker);
        const s = t.said.at(-1)!;
        const q = t.rest.quoteAt(ticker, t.nowS())!;
        expect(s.bid!).toBeLessThan(s.ask!);
        expect(s.bid!).toBeGreaterThanOrEqual(100);
        expect(s.ask!).toBeLessThanOrEqual(9900);
        expect(s.ask! - s.bid!).toBe(q.ask - q.bid);
        expect(s.bid! + s.ask!).not.toBe(10000);
        spreads.add(s.ask! - s.bid!);
        t.clock.ms += 60_000;
      }
      expect(spreads.size).toBeGreaterThan(1); // the spread moves
    }
  });

  it('agrees with the book: the ticker\'s bid and ask are the book\'s best, and a change of spread goes out as deltas', () => {
    const t = setup();
    t.walk(BUSY);
    const before = t.deltas.mock.calls.length;
    let changed = false;
    for (let minute = 0; minute < 12; minute++) {
      const spread = t.said.at(-1)!.ask! - t.said.at(-1)!.bid!;
      t.clock.ms += 60_000;
      t.walk(BUSY);
      const s = t.said.at(-1)!;
      const book = t.book(BUSY);
      expect(s.bid).toBe(Math.max(...book.yes.keys()));
      expect(s.ask).toBe(Math.min(...book.no.keys()));
      expect(Math.max(...book.yes.keys())).toBeLessThan(Math.min(...book.no.keys()));
      if (s.ask! - s.bid! !== spread) changed = true;
    }
    expect(changed).toBe(true);
    expect(t.deltas.mock.calls.length).toBeGreaterThan(before);
  });

  it('keeps the best levels while the book walks', () => {
    const t = setup();
    t.walk(BUSY);
    const { bid, ask } = t.said[0]!;
    for (let i = 0; i < 300; i++) t.walkBook(BUSY);
    const book = t.book(BUSY);
    expect(Math.max(...book.yes.keys())).toBe(bid);
    expect(Math.min(...book.no.keys())).toBe(ask);
  });

  it('is never its own NO mirror, even at a centre of exactly 50 cents', () => {
    // A REST fake that says 50 cents with each spread of 1 to 4 cents (a centre of 50 with a spread of 2 or 4 cents is the symmetric case).
    for (const [last, spread] of [[5000, 200], [5000, 400], [4900, 100], [5000, 100], [5000, 300]] as const) {
      const stub = {
        walkStart: () => ({ last, openInterest: 100_000, volume: 0 }),
        quoteAt: () => ({ bid: last - Math.floor(spread / 200) * 100, ask: last - Math.floor(spread / 200) * 100 + spread }),
        openInterestNow: () => 100_000,
      };
      const t = setup(START_S, stub);
      t.walk('KXSYNBUSY-TODAY-T50');
      const s = t.said[0]!;
      expect(s.bid! + s.ask!).not.toBe(10000);
      expect(s.ask! - s.bid!).toBe(spread);
      expect(Math.abs(s.last! - last)).toBeLessThanOrEqual(100);
    }
  });

  it('works for a ticker the REST fake does not hold', () => {
    const t = setup();
    t.walk('NOSUCH-MARKET');
    const s = t.said[0]!;
    expect(s.bid!).toBeLessThan(s.ask!);
    expect(s.ask! - s.bid!).toBe(200);
    t.walk('NOSUCH-MARKET');
    expect(t.said[1]!.openInterest!).toBeGreaterThan(t.said[0]!.openInterest!);
  });
});

describe('the REST fake given to the feed', () => {
  it('is the one used: the walk starts where that fake\'s history ends, on its clock origin', () => {
    // A REST fake whose day anchor differs from the feed's clock origin (it was built a day earlier) still decides the start.
    const t = setup(START_S + 86_400 * 3);
    const spy = vi.spyOn(t.rest, 'walkStart');
    t.walk(BUSY);
    expect(spy).toHaveBeenCalledWith(BUSY, expect.any(Number));
  });
});
