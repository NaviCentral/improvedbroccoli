import { readdir, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MARKETDATA_MIGRATIONS, MarketDataStore } from './store';
import { DEFAULT_RETENTION, decodeBook, encodeBook, type RetentionPolicy, type TradeRow } from './recorder-store';

/**
 * The carried long policy (365 days of trades, 14 days of snapshots in full, thinned to 180), which the thinning and the clock guard were written
 * for. The default is now the rolling hour of decisions 18 and 21, which thins nothing (its own tests, "the rolling hour"); these tests keep
 * the general machinery checked on the long one.
 */
const LONG: RetentionPolicy = { tradesSec: 365 * 86_400, snapshotFullSec: 14 * 86_400, snapshotThinSec: 180 * 86_400 };
import { migrate, userVersion } from './migrations';
import { useTempDir } from '../test-support/temp-dir';

const tmp = useTempDir('improvedbroccoli-rec-');
const stores: MarketDataStore[] = [];
afterEach(() => {
  while (stores.length) {
    try {
      stores.pop()!.close();
    } catch {
      /* closed by the test */
    }
  }
});
const writer = async (): Promise<MarketDataStore> => {
  const s = await MarketDataStore.open(tmp.dir, 'production');
  stores.push(s);
  return s;
};
const reader = async (): Promise<MarketDataStore> => {
  const s = await MarketDataStore.openReader(tmp.dir, 'production');
  stores.push(s);
  return s;
};

const trade = (n: number, over: Partial<TradeRow> = {}): TradeRow => ({
  ticker: 'KX-A', tradeId: `t${n}`, ts: 1_000 + n, tsMs: null, yesPrice: 4200 + n, count: n, takerSide: 'yes', ...over,
});

describe('trades', () => {
  it('stores trades and returns them oldest first, within a range and a limit', async () => {
    const s = await writer();
    expect(s.putTrades([trade(3), trade(1), trade(2), trade(9, { ticker: 'KX-B' })])).toBe(4);
    expect(s.getTrades('KX-A', 0, 10_000, 100).map((t) => t.tradeId)).toEqual(['t1', 't2', 't3']);
    expect(s.getTrades('KX-A', 1_002, 1_003, 100).map((t) => t.tradeId)).toEqual(['t2', 't3']);
    expect(s.getTrades('KX-A', 0, 10_000, 2).map((t) => t.tradeId)).toEqual(['t1', 't2']);
    expect(s.getTrades('KX-B', 0, 10_000, 100)).toHaveLength(1);
  });

  it('ignores a trade it already has (same market and trade id) and counts only the new ones', async () => {
    const s = await writer();
    expect(s.putTrades([trade(1), trade(2)])).toBe(2);
    expect(s.putTrades([trade(2), trade(3)])).toBe(1);
    expect(s.getTrades('KX-A', 0, 10_000, 100)).toHaveLength(3);
    // The same id in another market is a different trade.
    expect(s.putTrades([trade(1, { ticker: 'KX-C' })])).toBe(1);
  });

  it('keeps integers exactly and a missing taker side as null', async () => {
    const s = await writer();
    s.putTrades([trade(1, { yesPrice: 9999, count: 123_456_789, takerSide: null })]);
    const [t] = s.getTrades('KX-A', 0, 10_000, 1);
    expect(t).toMatchObject({ yesPrice: 9999, count: 123_456_789, takerSide: null });
  });

  it("keeps Kalshi's millisecond time beside the second, and none as null", async () => {
    const s = await writer();
    s.putTrades([trade(1, { tsMs: 1_001_250 }), trade(2)]);
    expect(s.getTrades('KX-A', 0, 10_000, 10).map((t) => [t.ts, t.tsMs])).toEqual([[1_001, 1_001_250], [1_002, null]]);
  });

  it("reads the trades of one second in Kalshi's millisecond order, whatever their IDs sort as; a row with no milliseconds counts as the start of its second", async () => {
    const s = await writer();
    const at = (id: string, tsMs: number | null): TradeRow => trade(0, { tradeId: id, ts: 5_000, tsMs });
    // The IDs sort a, b, c, d, e, the reverse of when they happened (and d is an old row, with no milliseconds).
    s.putTrades([at('a', 5_000_900), at('b', 5_000_600), at('c', 5_000_300), at('d', null), at('e', 5_000_000)]);
    s.putTrades([trade(1, { tradeId: 'f', ts: 5_001, tsMs: 5_001_100 })]); // the next second comes after all of them
    s.putTrades([trade(2, { tradeId: 'g', ts: 4_999, tsMs: 4_999_999 })]); // and the one before comes before
    expect(s.getTrades('KX-A', 0, 10_000, 100).map((t) => t.tradeId)).toEqual(['g', 'd', 'e', 'c', 'b', 'a', 'f']);
  });

  it('refuses a fractional price, count or time: nothing from that call is stored', async () => {
    const s = await writer();
    expect(() => s.putTrades([trade(1), trade(2, { yesPrice: 42.5 })])).toThrow(/integer/);
    expect(() => s.putTrades([trade(3, { count: 1.5 })])).toThrow(/integer/);
    expect(() => s.putTrades([trade(4, { ts: 1.5 })])).toThrow(/integer/);
    expect(() => s.putTrades([trade(5, { tsMs: 1_005_000.5 })])).toThrow(/integer/);
    expect(s.getTrades('KX-A', 0, 10_000, 100)).toEqual([]);
  });
});

describe('book snapshots', () => {
  const book = { bids: [{ price: 4100, qty: 5 }, { price: 4000, qty: 12 }], asks: [{ price: 4200, qty: 3 }] };

  it('round-trips both sides, in order, through the compressed form', () => {
    expect(decodeBook(encodeBook(book.bids, book.asks))).toEqual(book);
    expect(decodeBook(encodeBook([], []))).toEqual({ bids: [], asks: [] });
  });

  it('is compact: a deep book takes far less than its JSON text', () => {
    const deep = Array.from({ length: 200 }, (_, i) => ({ price: 5000 - i * 10, qty: 100 + (i % 7) }));
    const raw = JSON.stringify(deep).length * 2;
    expect(encodeBook(deep, deep).byteLength).toBeLessThan(raw / 2);
  });

  it('refuses a damaged blob rather than returning nonsense', () => {
    const bad = encodeBook([{ price: 1, qty: 1 }], []);
    expect(() => decodeBook(bad.subarray(0, 10))).toThrow();
  });

  it('stores snapshots, returns them in time order, and replaces one for the same market and second', async () => {
    const s = await writer();
    s.putBookSnapshots([{ ticker: 'KX-A', ts: 120, ...book }, { ticker: 'KX-A', ts: 60, ...book }, { ticker: 'KX-B', ts: 60, ...book }]);
    expect(s.getBookSnapshots('KX-A', 0, 1000, 10).map((b) => b.ts)).toEqual([60, 120]);
    s.putBookSnapshots([{ ticker: 'KX-A', ts: 60, bids: [{ price: 1, qty: 1 }], asks: [] }]);
    const again = s.getBookSnapshots('KX-A', 0, 1000, 10);
    expect(again).toHaveLength(2);
    expect(again[0]!.bids).toEqual([{ price: 1, qty: 1 }]);
    expect(s.getBookSnapshots('KX-A', 100, 1000, 10).map((b) => b.ts)).toEqual([120]);
  });
});

describe('spans (gap marking)', () => {
  it('opens a span, keeps it alive, and closes it with a reason', async () => {
    const s = await writer();
    const [id] = s.openSpans([{ ticker: 'KX-A', kind: 'trades', ts: 100 }]);
    expect(s.getSpans('KX-A', 0, 1000)).toEqual([
      { id, ticker: 'KX-A', kind: 'trades', startTs: 100, endTs: null, lastSeenTs: 100, endReason: null },
    ]);
    s.touchSpans([id!], 160);
    expect(s.getSpans('KX-A', 0, 1000)[0]!.lastSeenTs).toBe(160);
    s.closeSpans([{ id: id!, ts: 200, reason: 'disconnect' }]);
    expect(s.getSpans('KX-A', 0, 1000)[0]).toMatchObject({ endTs: 200, endReason: 'disconnect', lastSeenTs: 200 });
  });

  it('never lets last-seen go backwards, never ends a span before it started, and leaves a closed span alone', async () => {
    const s = await writer();
    const [id] = s.openSpans([{ ticker: 'KX-A', kind: 'book', ts: 100 }]);
    s.touchSpans([id!], 150);
    s.touchSpans([id!], 120);
    expect(s.getSpans('KX-A', 0, 1000)[0]!.lastSeenTs).toBe(150);
    s.closeSpans([{ id: id!, ts: 50, reason: 'shutdown' }]);
    expect(s.getSpans('KX-A', 0, 1000)[0]).toMatchObject({ startTs: 100, endTs: 100, endReason: 'shutdown' });
    s.closeSpans([{ id: id!, ts: 500, reason: 'resync' }]);
    s.touchSpans([id!], 900);
    expect(s.getSpans('KX-A', 0, 1000)[0]).toMatchObject({ endTs: 100, endReason: 'shutdown', lastSeenTs: 150 });
  });

  it('a market never has two open spans of one kind: opening again closes the old one where it was last seen alive, not at the new start', async () => {
    const s = await writer();
    const [id] = s.openSpans([{ ticker: 'KX-A', kind: 'book', ts: 100 }]);
    s.touchSpans([id!], 150);
    s.openSpans([{ ticker: 'KX-A', kind: 'book', ts: 300 }, { ticker: 'KX-A', kind: 'trades', ts: 300 }]);
    const spans = s.getSpans('KX-A', 0, 1000);
    expect(spans.filter((x) => x.endTs === null)).toHaveLength(2);
    expect(spans.find((x) => x.startTs === 100)).toMatchObject({ endTs: 150, endReason: 'restart' }); // not 300: nothing says it lived on
  });

  it('an unknown reason is refused, and nothing in that call changes', async () => {
    const s = await writer();
    const [a, b] = s.openSpans([{ ticker: 'KX-A', kind: 'trades', ts: 100 }, { ticker: 'KX-B', kind: 'trades', ts: 100 }]);
    expect(() => s.closeSpans([{ id: a!, ts: 200, reason: 'disconnect' }, { id: b!, ts: 200, reason: 'because' as never }])).toThrow(/reason/);
    expect(s.getSpans('KX-A', 0, 1000)[0]!.endTs).toBeNull();
  });

  it('after a crash the next start closes what was left open at its last-seen time, with the reason crash', async () => {
    const s = await writer();
    const [id] = s.openSpans([{ ticker: 'KX-A', kind: 'trades', ts: 100 }]);
    s.touchSpans([id!], 340);
    s.openSpans([{ ticker: 'KX-B', kind: 'book', ts: 500 }]);
    const done = s.openSpans([{ ticker: 'KX-C', kind: 'book', ts: 500 }]);
    s.closeSpans([{ id: done[0]!, ts: 600, reason: 'unwatched' }]);
    expect(s.closeDanglingSpans()).toBe(2);
    expect(s.getSpans('KX-A', 0, 10_000)[0]).toMatchObject({ endTs: 340, endReason: 'crash' });
    expect(s.getSpans('KX-B', 0, 10_000)[0]).toMatchObject({ endTs: 500, endReason: 'crash' });
    expect(s.getSpans('KX-C', 0, 10_000)[0]).toMatchObject({ endTs: 600, endReason: 'unwatched' });
    expect(s.closeDanglingSpans()).toBe(0);
  });

  it('returns the spans that overlap a range, including one still open', async () => {
    const s = await writer();
    const ids = s.openSpans([{ ticker: 'KX-A', kind: 'trades', ts: 100 }]);
    s.closeSpans([{ id: ids[0]!, ts: 200, reason: 'disconnect' }]);
    s.openSpans([{ ticker: 'KX-A', kind: 'trades', ts: 300 }]);
    expect(s.getSpans('KX-A', 150, 250).map((x) => x.startTs)).toEqual([100]);
    expect(s.getSpans('KX-A', 201, 299)).toEqual([]);
    expect(s.getSpans('KX-A', 250, 1000).map((x) => x.startTs)).toEqual([300]);
    expect(s.getSpans('KX-A', 200, 300).map((x) => x.startTs)).toEqual([100, 300]);
    expect(s.getSpans('KX-OTHER', 0, 1000)).toEqual([]);
  });
});

describe('retention', () => {
  const DAY = 86_400;
  const NOW = 1_000 * DAY;

  /** Repeats the step while it says there is more, and adds up what it did (thinning goes one day per step). */
  function stepsUntilDone(s: MarketDataStore, now: number, limit = 5000): { snapshotsDeleted: number; snapshotsThinned: number; tradesDeleted: number; spansDeleted: number; steps: number } {
    const t = { snapshotsDeleted: 0, snapshotsThinned: 0, tradesDeleted: 0, spansDeleted: 0, steps: 0 };
    for (;;) {
      const r = s.runRetentionStep(now, LONG, limit);
      t.steps += 1;
      t.snapshotsDeleted += r.snapshotsDeleted;
      t.snapshotsThinned += r.snapshotsThinned;
      t.tradesDeleted += r.tradesDeleted;
      t.spansDeleted += r.spansDeleted;
      if (!r.more) return t;
      if (t.steps > 400) throw new Error('retention never finished');
    }
  }

  it('deletes trades older than the limit and keeps the rest', async () => {
    const s = await writer();
    s.putTrades([trade(1, { ts: NOW - 366 * DAY }), trade(2, { ts: NOW - 364 * DAY }), trade(3, { ts: NOW })]);
    const r = s.runRetentionStep(NOW, LONG);
    expect(r.tradesDeleted).toBe(1);
    expect(s.getTrades('KX-A', 0, NOW + 1, 10).map((t) => t.tradeId)).toEqual(['t2', 't3']);
  });

  it('keeps every snapshot for 14 days, then one per market per hour until 180 days, then none', async () => {
    const s = await writer();
    const b = { bids: [{ price: 4100, qty: 1 }], asks: [] };
    const hourStart = NOW - 30 * DAY; // 30 days back: in the thinned band
    const hourOld = Math.floor((NOW - 100 * DAY) / 3600) * 3600; // an hour boundary, also in the band
    s.putBookSnapshots([
      // recent: all kept
      { ticker: 'KX-A', ts: NOW - 60, ...b }, { ticker: 'KX-A', ts: NOW - 120, ...b }, { ticker: 'KX-A', ts: NOW - 13 * DAY, ...b },
      // thinned band: three in one hour of one market, two in the same hour of another market
      { ticker: 'KX-A', ts: hourOld + 10, ...b }, { ticker: 'KX-A', ts: hourOld + 70, ...b }, { ticker: 'KX-A', ts: hourOld + 130, ...b },
      { ticker: 'KX-B', ts: hourOld + 20, ...b }, { ticker: 'KX-B', ts: hourOld + 80, ...b },
      { ticker: 'KX-A', ts: hourStart, ...b },
      // too old: gone
      { ticker: 'KX-A', ts: NOW - 181 * DAY, ...b },
    ]);
    const r = stepsUntilDone(s, NOW);
    expect(r).toMatchObject({ snapshotsDeleted: 1, snapshotsThinned: 3 });
    const a = s.getBookSnapshots('KX-A', 0, NOW + 1, 100).map((x) => x.ts);
    expect(a).toEqual([hourStart, hourOld + 10, NOW - 13 * DAY, NOW - 120, NOW - 60].sort((x, y) => x - y));
    expect(s.getBookSnapshots('KX-B', 0, NOW + 1, 100).map((x) => x.ts)).toEqual([hourOld + 20]);
  });

  it('works in bounded steps: with a small limit it says there is more, and repeated calls finish the job', async () => {
    const s = await writer();
    s.putTrades([trade(900, { ticker: 'KX-ANCHOR', ts: NOW - 5 })]); // something recent, so the clock guard does not apply
    s.putTrades(Array.from({ length: 25 }, (_, i) => trade(i, { ts: NOW - 400 * DAY })));
    let steps = 0;
    let total = 0;
    for (;;) {
      const r = s.runRetentionStep(NOW, LONG, 10);
      steps += 1;
      total += r.tradesDeleted;
      if (!r.more) break;
      expect(steps).toBeLessThan(10);
    }
    expect(total).toBe(25);
    expect(steps).toBe(3);
    expect(s.getTrades('KX-A', 0, NOW, 100)).toEqual([]);
  });

  it('drops a closed span whose data is gone, and never an open one or one that is still needed', async () => {
    const s = await writer();
    s.putTrades([trade(900, { ticker: 'KX-ANCHOR', ts: NOW - 5 })]); // something recent, so the clock guard does not apply
    const ids = s.openSpans([
      { ticker: 'KX-A', kind: 'trades', ts: NOW - 500 * DAY }, // old trades span
      { ticker: 'KX-A', kind: 'book', ts: NOW - 200 * DAY }, // old book span
      { ticker: 'KX-B', kind: 'trades', ts: NOW - 500 * DAY }, // old but left open
      { ticker: 'KX-C', kind: 'trades', ts: NOW - 100 * DAY }, // recent
    ]);
    s.closeSpans([
      { id: ids[0]!, ts: NOW - 450 * DAY, reason: 'unwatched' },
      { id: ids[1]!, ts: NOW - 190 * DAY, reason: 'unwatched' },
      { id: ids[3]!, ts: NOW - 99 * DAY, reason: 'unwatched' },
    ]);
    expect(stepsUntilDone(s, NOW).spansDeleted).toBe(2);
    expect(s.getSpans('KX-B', 0, NOW)).toHaveLength(1);
    expect(s.getSpans('KX-C', 0, NOW)).toHaveLength(1);
    expect(s.getSpans('KX-A', 0, NOW)).toEqual([]);
  });

  it('a trades span is kept as long as trades are (a book span is judged by the snapshot limit, not the trade limit)', async () => {
    const s = await writer();
    s.putTrades([trade(900, { ticker: 'KX-ANCHOR', ts: NOW - 5 })]); // something recent, so the clock guard does not apply
    const ids = s.openSpans([{ ticker: 'KX-A', kind: 'trades', ts: NOW - 250 * DAY }, { ticker: 'KX-A', kind: 'book', ts: NOW - 250 * DAY }]);
    s.closeSpans(ids.map((id) => ({ id, ts: NOW - 240 * DAY, reason: 'unwatched' as const })));
    stepsUntilDone(s, NOW);
    expect(s.getSpans('KX-A', 0, NOW).map((x) => x.kind)).toEqual(['trades']);
  });
});

describe('the rolling hour (decisions 18 and 21): the default', () => {
  const NOW = 1_780_000_000;
  const b = { bids: [{ price: 4100, qty: 1 }], asks: [] };
  /** Runs the default policy's steps until it says there is no more. */
  function clean(s: MarketDataStore, now: number): void {
    for (let i = 0; i < 50; i++) if (!s.runRetentionStep(now).more) return;
    throw new Error('retention never finished');
  }

  it('is every trade and every book snapshot of the last 60 minutes, with nothing thinned', () => {
    expect(DEFAULT_RETENTION).toEqual({ tradesSec: 3600, snapshotFullSec: 3600, snapshotThinSec: 3600 });
  });

  it('deletes trades and snapshots older than the hour, keeps the hour itself, and thins none: two in one hour of one market both stay', async () => {
    const s = await writer();
    s.putTrades([trade(1, { ts: NOW - 3601 }), trade(2, { ts: NOW - 3600 }), trade(3, { ts: NOW - 60 })]);
    s.putBookSnapshots([
      { ticker: 'KX-A', ts: NOW - 7200, ...b },
      { ticker: 'KX-A', ts: NOW - 3601, ...b },
      { ticker: 'KX-A', ts: NOW - 3600, ...b },
      { ticker: 'KX-A', ts: NOW - 1800, ...b },
      { ticker: 'KX-A', ts: NOW - 1790, ...b },
      { ticker: 'KX-A', ts: NOW - 10, ...b },
    ]);
    clean(s, NOW);
    expect(s.getTrades('KX-A', 0, NOW + 1, 10).map((t) => t.tradeId)).toEqual(['t2', 't3']);
    expect(s.getBookSnapshots('KX-A', 0, NOW + 1, 100).map((x) => x.ts)).toEqual([NOW - 3600, NOW - 1800, NOW - 1790, NOW - 10]);
  });

  it('a minute later, the minute that has aged past the hour goes too: the hour rolls', async () => {
    const s = await writer();
    s.putTrades([trade(1, { ts: NOW - 3590 }), trade(2, { ts: NOW - 3530 }), trade(3, { ts: NOW - 60 })]);
    clean(s, NOW);
    expect(s.getTrades('KX-A', 0, NOW + 1, 10).map((t) => t.tradeId)).toEqual(['t1', 't2', 't3']);
    clean(s, NOW + 60);
    expect(s.getTrades('KX-A', 0, NOW + 61, 10).map((t) => t.tradeId)).toEqual(['t2', 't3']);
  });

  it("under the clock guard, keeps everything stored before this start and still rolls this run's own rows (a run after a long pause)", async () => {
    const s = await writer();
    const started = NOW - 7200; // this run began two hours ago; before it, nothing newer than 40 days
    s.putTrades([trade(1, { ts: NOW - 40 * 86_400 }), trade(2, { ts: NOW - 3700 }), trade(3, { ts: NOW - 60 })]);
    s.putBookSnapshots([{ ticker: 'KX-A', ts: NOW - 40 * 86_400, ...b }, { ticker: 'KX-A', ts: NOW - 3700, ...b }, { ticker: 'KX-A', ts: NOW - 60, ...b }]);
    const ids = s.openSpans([
      { ticker: 'KX-OLD', kind: 'trades', ts: NOW - 41 * 86_400 },
      { ticker: 'KX-RUN', kind: 'trades', ts: started + 10 },
    ]);
    s.closeSpans([
      { id: ids[0]!, ts: NOW - 40 * 86_400, reason: 'unwatched' },
      { id: ids[1]!, ts: NOW - 3700, reason: 'unwatched' },
    ]);
    const r = s.runRetentionStep(NOW, DEFAULT_RETENTION, 5000, started);
    expect(r).toMatchObject({ skipped: 'clock', tradesDeleted: 1, snapshotsDeleted: 1, spansDeleted: 1, snapshotsThinned: 0, more: false });
    expect(s.getTrades('KX-A', 0, NOW + 1, 10).map((t) => t.tradeId)).toEqual(['t1', 't3']);
    expect(s.getBookSnapshots('KX-A', 0, NOW + 1, 10).map((x) => x.ts)).toEqual([NOW - 40 * 86_400, NOW - 60]);
    expect(s.getSpans('KX-OLD', 0, NOW)).toHaveLength(1);
    expect(s.getSpans('KX-RUN', 0, NOW)).toEqual([]);
  });

  it('under the clock guard with no start given, deletes nothing at all', async () => {
    const s = await writer();
    s.putTrades([trade(1, { ts: NOW - 40 * 86_400 })]);
    expect(s.runRetentionStep(NOW + 3600)).toMatchObject({ skipped: 'clock', tradesDeleted: 0 });
    expect(s.getTrades('KX-A', 0, NOW + 1, 10)).toHaveLength(1);
  });

  it('drops a closed span that ended before the hour, of either kind, and keeps an open one or one inside it', async () => {
    const s = await writer();
    s.putTrades([trade(900, { ticker: 'KX-ANCHOR', ts: NOW - 5 })]);
    const ids = s.openSpans([
      { ticker: 'KX-A', kind: 'trades', ts: NOW - 9000 },
      { ticker: 'KX-A', kind: 'book', ts: NOW - 9000 },
      { ticker: 'KX-B', kind: 'trades', ts: NOW - 9000 }, // left open
      { ticker: 'KX-C', kind: 'book', ts: NOW - 4000 },
    ]);
    s.closeSpans([
      { id: ids[0]!, ts: NOW - 3700, reason: 'unwatched' },
      { id: ids[1]!, ts: NOW - 3700, reason: 'unwatched' },
      { id: ids[3]!, ts: NOW - 1000, reason: 'unwatched' },
    ]);
    clean(s, NOW);
    expect(s.getSpans('KX-A', 0, NOW)).toEqual([]);
    expect(s.getSpans('KX-B', 0, NOW)).toHaveLength(1);
    expect(s.getSpans('KX-C', 0, NOW)).toHaveLength(1);
  });
});

describe('retention in day steps, and the clock guard', () => {
  const DAY = 86_400;
  const NOW = 1_000 * DAY;
  const b = { bids: [{ price: 4100, qty: 1 }], asks: [] };

  it('thins ONE day of snapshots per step, from the oldest, and remembers where it stopped (the next step goes on from there)', async () => {
    const s = await writer();
    s.putTrades([trade(900, { ticker: 'KX-ANCHOR', ts: NOW - 5 })]); // something recent, so the clock guard does not apply
    const hour = (daysAgo: number, h: number) => Math.floor((NOW - daysAgo * DAY) / DAY) * DAY + h * 3600;
    const rows = [];
    for (const d of [100, 99, 98]) for (let k = 0; k < 4; k++) rows.push({ ticker: 'KX-A', ts: hour(d, 5) + k * 600, ...b }); // four in one hour, three days
    s.putBookSnapshots(rows);
    const r1 = s.runRetentionStep(NOW, LONG);
    expect(r1).toMatchObject({ snapshotsThinned: 3, more: true }); // the first day only
    expect(s.getBookSnapshots('KX-A', 0, NOW, 100)).toHaveLength(12 - 3);
    const r2 = s.runRetentionStep(NOW, LONG);
    expect(r2).toMatchObject({ snapshotsThinned: 3, more: true });
    const r3 = s.runRetentionStep(NOW, LONG);
    expect(r3).toMatchObject({ snapshotsThinned: 3 });
    expect(s.getBookSnapshots('KX-A', 0, NOW, 100)).toHaveLength(3);
    // and a day once done is not looked at again
    expect(stepsUntilDoneSimple(s)).toBe(0);
  });

  function stepsUntilDoneSimple(s: MarketDataStore): number {
    let thinned = 0;
    for (let i = 0; i < 400; i++) {
      const r = s.runRetentionStep(NOW, LONG);
      thinned += r.snapshotsThinned;
      if (!r.more) break;
    }
    return thinned;
  }

  it('skips over empty days: a file with nothing to thin is done in one step, not one per day', async () => {
    const s = await writer();
    s.putBookSnapshots([{ ticker: 'KX-A', ts: NOW - 1000, ...b }]); // recent: nothing in the thinning band
    expect(s.runRetentionStep(NOW, LONG)).toMatchObject({ more: false, snapshotsThinned: 0 });
  });

  it('a snapshot that ages into the thinning band later is thinned then, not missed', async () => {
    const s = await writer();
    const t0 = NOW - 10 * DAY;
    s.putBookSnapshots([0, 1, 2].map((k) => ({ ticker: 'KX-A', ts: t0 + k * 60, ...b })));
    expect(stepsUntilDoneSimple(s)).toBe(0); // 10 days old: still full resolution
    const later = NOW + 8 * DAY; // now 18 days old
    let thinned = 0;
    for (let i = 0; i < 400; i++) {
      const r = s.runRetentionStep(later, LONG);
      thinned += r.snapshotsThinned;
      if (!r.more) break;
    }
    expect(thinned).toBe(2);
    expect(s.getBookSnapshots('KX-A', 0, later, 100)).toHaveLength(1);
  });

  it('does nothing when nothing stored is newer than 30 days before the clock (a clock set ahead must not delete the data)', async () => {
    const s = await writer();
    s.putTrades([trade(1, { ts: NOW - 500 * DAY }), trade(2, { ts: NOW - 40 * DAY })]);
    s.putBookSnapshots([{ ticker: 'KX-A', ts: NOW - 450 * DAY, ...b }]);
    const r = s.runRetentionStep(NOW, LONG);
    expect(r).toMatchObject({ skipped: 'clock', tradesDeleted: 0, snapshotsDeleted: 0, more: false });
    expect(s.getTrades('KX-A', 0, NOW, 10)).toHaveLength(2);
    expect(s.getBookSnapshots('KX-A', 0, NOW, 10)).toHaveLength(1);
  });

  it('data written under the suspect clock itself does not vouch for it: only data from before `knownBefore` counts', async () => {
    const s = await writer();
    const wrong = NOW + 60 * DAY; // the clock is 60 days ahead; the recorder started at that wrong time
    s.putTrades([trade(1, { ts: NOW - 300 * DAY }), trade(2, { ts: NOW - 2 * DAY })]); // from the earlier, right-clocked run
    const [id] = s.openSpans([{ ticker: 'KX-B', kind: 'trades', ts: wrong }]); // this run's span, stamped by the wrong clock...
    s.touchSpans([id!], wrong + 30); // ...and kept alive
    s.putBookSnapshots([{ ticker: 'KX-A', ts: wrong + 5, ...b }]);
    s.putTrades([trade(3, { ticker: 'KX-C', ts: wrong + 10 })]); // and a trade stamped after the start
    expect(s.runRetentionStep(wrong + 60, LONG, undefined, wrong)).toMatchObject({ skipped: 'clock', tradesDeleted: 0 });
    expect(s.getTrades('KX-A', 0, wrong, 10)).toHaveLength(2);
    // without the start time, this run's own data would have passed the guard
    expect(s.runRetentionStep(wrong + 60, LONG)).not.toMatchObject({ skipped: 'clock' });
  });

  it('with the clock right, data from before the start counts (retention runs as usual)', async () => {
    const s = await writer();
    s.putTrades([trade(1, { ts: NOW - 500 * DAY }), trade(2, { ts: NOW - 3 * DAY })]);
    expect(s.runRetentionStep(NOW, LONG, undefined, NOW - 1)).toMatchObject({ tradesDeleted: 1 });
  });

  it('a clock BEHIND the data deletes and thins nothing', async () => {
    const s = await writer();
    s.putTrades([trade(1, { ts: NOW - 100 * DAY }), trade(2, { ts: NOW })]);
    s.putBookSnapshots([0, 1, 2].map((k) => ({ ticker: 'KX-A', ts: NOW - 20 * DAY + k * 60, ...b })));
    const behind = NOW - 100 * DAY;
    const r = s.runRetentionStep(behind, LONG);
    expect(r).toMatchObject({ tradesDeleted: 0, snapshotsThinned: 0, snapshotsDeleted: 0 });
    expect(s.getTrades('KX-A', 0, NOW + 1, 10)).toHaveLength(2);
    expect(s.getBookSnapshots('KX-A', 0, NOW, 10)).toHaveLength(3);
  });

  it('the guard counts an open span that was recently alive as something recorded', async () => {
    const s = await writer();
    s.putTrades([trade(1, { ts: NOW - 500 * DAY })]);
    const [id] = s.openSpans([{ ticker: 'KX-B', kind: 'trades', ts: NOW - 20 * DAY }]);
    s.touchSpans([id!], NOW - 10 * DAY);
    expect(s.runRetentionStep(NOW, LONG)).toMatchObject({ tradesDeleted: 1 });
  });

  it('just inside 30 days it runs, just outside it does not', async () => {
    const s = await writer();
    s.putTrades([trade(1, { ts: NOW - 500 * DAY }), trade(2, { ts: NOW - 31 * DAY })]);
    expect(s.runRetentionStep(NOW, LONG)).toMatchObject({ skipped: 'clock' });
    expect(s.runRetentionStep(NOW - 2 * DAY, LONG)).toMatchObject({ tradesDeleted: 1 });
  });

  it('a thinning cursor left AHEAD by a clock that was set forward does not suppress thinning once the clock is right again', async () => {
    const s = await writer();
    s.putTrades([trade(900, { ticker: 'KX-ANCHOR', ts: NOW - 5 })]);
    // The clock was 25 days ahead for a step: with nothing in its band, the step stores its cursor 25 days ahead of the true limit.
    s.runRetentionStep(NOW + 25 * DAY, LONG);
    // The clock is right again. Four snapshots recorded a day later, in one hour, are in the band by NOW + 20 days.
    const t = Math.floor((NOW + DAY) / 3600) * 3600;
    s.putBookSnapshots([0, 1, 2, 3].map((k) => ({ ticker: 'KX-A', ts: t + k * 600, ...b })));
    const later = NOW + 20 * DAY;
    let thinned = 0;
    for (let i = 0; i < 400; i++) {
      const r = s.runRetentionStep(later, LONG);
      thinned += r.snapshotsThinned;
      if (!r.more) break;
    }
    expect(thinned).toBe(3);
  });

  it('runs as soon as something recent has been recorded (the old data is then really old, not a wrong clock)', async () => {
    const s = await writer();
    s.putTrades([trade(1, { ts: NOW - 500 * DAY }), trade(2, { ts: NOW - 5 })]);
    expect(s.runRetentionStep(NOW, LONG)).toMatchObject({ tradesDeleted: 1 });
    expect(s.getTrades('KX-A', 0, NOW, 10).map((t) => t.tradeId)).toEqual(['t2']);
  });

  it('an empty file is not "a wrong clock"', async () => {
    const s = await writer();
    expect(s.runRetentionStep(NOW, LONG)).toMatchObject({ more: false });
    expect(s.runRetentionStep(NOW, LONG).skipped).toBeUndefined();
  });
});

describe('backups are written under a temporary name', () => {
  it('a half-written backup left by a run that died is removed, and never counted as a backup', async () => {
    const file = tmp.file('marketdata.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL');
    await migrate(raw, MARKETDATA_MIGRATIONS.slice(0, 3), { file, keepBackups: 1 });
    raw.close();
    const leftover = tmp.file('marketdata.db.bak-20200101T000000-v3.part');
    await writeFile(leftover, 'half a file');
    const s = await writer();
    const names = await readdir(tmp.dir);
    expect(names.some((n) => n.endsWith('.part'))).toBe(false);
    expect(names.filter((n) => /\.bak-\d{8}T\d{6}-v3$/.test(n))).toHaveLength(1);
    expect(s.migration.backup).toBeTruthy();
  });

  it('an earlier good backup is not pushed out by a partial file of a later run', async () => {
    const file = tmp.file('marketdata.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL');
    await migrate(raw, MARKETDATA_MIGRATIONS.slice(0, 2), { file, keepBackups: 1, now: () => new Date('2026-01-01T00:00:00Z') });
    await migrate(raw, MARKETDATA_MIGRATIONS.slice(0, 3), { file, keepBackups: 1, now: () => new Date('2026-02-01T00:00:00Z') });
    raw.close();
    const good = (await readdir(tmp.dir)).filter((n) => /\.bak-/.test(n));
    expect(good).toHaveLength(1);
    await writeFile(tmp.file('marketdata.db.bak-20260301T000000-v3.part'), 'partial');
    expect((await readdir(tmp.dir)).filter((n) => /\.bak-\d{8}T\d{6}-v\d+$/.test(n))).toEqual(good); // the partial file is not a rotation candidate
  });
});

describe('the file', () => {
  it('reports its size and its free space, and a checkpoint can truncate the WAL', async () => {
    const s = await writer();
    s.putTrades(Array.from({ length: 500 }, (_, i) => trade(i)));
    const stats = s.fileStats();
    expect(stats.bytes).toBeGreaterThan(0);
    expect(stats.freeBytes).toBeGreaterThanOrEqual(0);
    expect(stats.freeBytes).toBeLessThan(stats.bytes);
    expect(s.checkpointWal().complete).toBe(true);
  });
});

describe('the reader', () => {
  it('sees what the writer has committed, and cannot write', async () => {
    const w = await writer();
    const r = await reader();
    expect(r.getTrades('KX-A', 0, 10_000, 10)).toEqual([]);
    w.putTrades([trade(1)]);
    expect(r.getTrades('KX-A', 0, 10_000, 10)).toHaveLength(1);
    expect(() => r.putTrades([trade(2)])).toThrow(/readonly|read-only|read only/i);
    expect(() => r.setMeta('k', 'v')).toThrow(/readonly|read-only|read only/i);
    expect(w.getTrades('KX-A', 0, 10_000, 10)).toHaveLength(1);
  });

  it('keeps reading while the writer is in the middle of a write', async () => {
    const w = await writer();
    const r = await reader();
    w.putTrades([trade(1)]);
    // The writer has an open transaction (it holds the write lock); a reader is not blocked by it.
    const raw = new DatabaseSync(tmp.file('marketdata.db'));
    raw.exec('PRAGMA busy_timeout = 100');
    raw.exec('BEGIN IMMEDIATE');
    try {
      raw.prepare('INSERT INTO trades (ticker, trade_id, ts, yes_price, count) VALUES (?, ?, ?, ?, ?)').run('KX-A', 'tx', 5, 1, 1);
      expect(r.getTrades('KX-A', 0, 10_000, 10)).toHaveLength(1); // the committed row only
    } finally {
      raw.exec('ROLLBACK');
      raw.close();
    }
  });

  it('refuses a file that has not been migrated to this build, instead of reading a half-made schema', async () => {
    const file = tmp.file('marketdata.db');
    const raw = new DatabaseSync(file);
    await migrate(raw, MARKETDATA_MIGRATIONS.slice(0, 3), { file, keepBackups: 1 });
    raw.close();
    await expect(MarketDataStore.openReader(tmp.dir, 'production')).rejects.toThrow(new RegExp(`schema v3, expected v${LATEST}`));
  });
});

/** The schema version of this build. */
const LATEST = MARKETDATA_MIGRATIONS.at(-1)!.version;

describe('the v4 migration', () => {
  /** A database exactly as the last release made it (v3), with a little data in it. */
  async function makeV3(): Promise<string> {
    const file = tmp.file('marketdata.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL');
    await migrate(raw, MARKETDATA_MIGRATIONS.slice(0, 3), { file, keepBackups: 1 });
    raw.exec(`INSERT INTO meta (key, value) VALUES ('k', 'v')`);
    raw.exec(`INSERT INTO candles (ticker, period_minutes, end_ts, volume, open_interest, p_close) VALUES ('KX-A', 1, 60, 7, 3, 4200)`);
    raw.exec(`INSERT INTO candle_coverage (ticker, period_minutes, lo, hi) VALUES ('KX-A', 1, 0, 60)`);
    expect(userVersion(raw)).toBe(3);
    raw.close();
    return file;
  }

  it('upgrades v3 to the latest with a backup first, keeps every existing row, and adds the empty recorder tables', async () => {
    await makeV3();
    const s = await writer();
    expect(s.migration).toMatchObject({ from: 3, to: LATEST });
    expect(s.migration.backup).toMatch(/marketdata\.db\.bak-\d{8}T\d{6}-v3$/);
    expect((await readdir(tmp.dir)).some((f) => /\.bak-.*-v3$/.test(f))).toBe(true);
    expect(s.schemaVersion()).toBe(LATEST);
    expect(s.getMeta('k')).toBe('v');
    expect(s.getCandles('KX-A', 1, 0, 100)).toHaveLength(1);
    expect(s.getCoverage('KX-A', 1)).toEqual([{ lo: 0, hi: 60 }]);
    expect(s.getTrades('KX-A', 0, 1e9, 10)).toEqual([]);
    expect(s.getSpans('KX-A', 0, 1e9)).toEqual([]);
    // The backup is a v3 file with the old data, untouched by the migration.
    const bak = new DatabaseSync(s.migration.backup!, { readOnly: true });
    expect(userVersion(bak)).toBe(3);
    expect(bak.prepare('SELECT COUNT(*) AS n FROM candles').get()).toEqual({ n: 1 });
    expect(() => bak.prepare('SELECT 1 FROM trades').get()).toThrow();
    bak.close();
  });

  it('a failure part-way leaves the database at v3 with its data, and the backup is there', async () => {
    await makeV3();
    const failing = MARKETDATA_MIGRATIONS.map((m) =>
      m.version === 4 ? { ...m, up: (db: DatabaseSync) => { m.up(db); throw new Error('disk full'); } } : m,
    );
    await expect(MarketDataStore.open(tmp.dir, 'production', failing)).rejects.toThrow(/migration 4 \(recorder\) failed: disk full/);
    const raw = new DatabaseSync(tmp.file('marketdata.db'));
    expect(userVersion(raw)).toBe(3);
    expect(raw.prepare('SELECT COUNT(*) AS n FROM candles').get()).toEqual({ n: 1 });
    expect(() => raw.prepare('SELECT 1 FROM trades').get()).toThrow(); // the half-made tables were rolled back
    raw.close();
    expect((await readdir(tmp.dir)).some((f) => /\.bak-.*-v3$/.test(f))).toBe(true);
    // And a later start with the real migrations succeeds from v3.
    const s = await writer();
    expect(s.schemaVersion()).toBe(LATEST);
  });

  it('v4 makes the indexes the queries and the clean-up depend on', async () => {
    const s = await writer();
    s.close();
    const raw = new DatabaseSync(tmp.file('marketdata.db'), { readOnly: true });
    const names = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
    raw.close();
    for (const n of ['trades_time', 'trades_age', 'book_snapshots_age', 'spans_market', 'spans_open']) expect(names, n).toContain(n);
  });

  it('a fresh database goes straight to the latest version with no backup (there is nothing to back up)', async () => {
    const s = await writer();
    expect(s.migration).toMatchObject({ from: 0, to: LATEST });
    expect(s.migration.backup).toBeUndefined();
  });
});
