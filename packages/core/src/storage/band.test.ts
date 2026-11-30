/** The recorded band: the best bid and ask of the stored book snapshots, one point per slot. */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTempDir } from '../test-support/temp-dir';
import { getBand } from './recorder-store';
import { MarketDataStore } from './store';

const tmp = useTempDir('improvedbroccoli-band-');
let store: MarketDataStore;
beforeEach(async () => {
  store = await MarketDataStore.open(tmp.dir, 'production');
});
afterEach(async () => {
  try {
    store.close();
  } catch {
    /* closed by the test */
  }
});

const L = (price: number, qty = 100) => ({ price, qty });
const snap = (ts: number, bid: number | null, ask: number | null, ticker = 'KX-A') => ({
  ticker,
  ts,
  bids: bid === null ? [] : [L(bid), L(bid - 100)],
  asks: ask === null ? [] : [L(ask), L(ask + 100)],
});
const T = 1_800_000_000;

describe('the recorded band', () => {
  it('gives the best bid and ask of each stored snapshot, oldest first, and null for an empty side', () => {
    store.putBookSnapshots([snap(T, 4100, 4200), snap(T + 60, 4150, null), snap(T + 120, null, 4300)]);
    expect(store.getBand('KX-A', T, T + 1000, 1)).toEqual({
      points: [
        { ts: T, bid: 4100, ask: 4200 },
        { ts: T + 60, bid: 4150, ask: null },
        { ts: T + 120, bid: null, ask: 4300 },
      ],
      truncated: false,
    });
  });

  it('keeps the LAST snapshot of each period slot, and only the ones in [from, to) of the market asked for', () => {
    const base = Math.floor(T / 3600) * 3600; // the start of an hour
    store.putBookSnapshots([
      snap(base + 10, 1000, 2000),
      snap(base + 70, 1100, 2100),
      snap(base + 3590, 1200, 2200), // the last of the first hour
      snap(base + 3600, 1300, 2300), // the first of the next
      snap(base + 3700, 1400, 2400), // the last of the next
      snap(base + 7200, 9999, 9999), // at `to`: not included
      snap(base + 100, 7777, 8888, 'KX-OTHER'),
    ]);
    expect(store.getBand('KX-A', base, base + 7200, 60).points).toEqual([
      { ts: base + 3590, bid: 1200, ask: 2200 },
      { ts: base + 3700, bid: 1400, ask: 2400 },
    ]);
    expect(store.getBand('KX-A', base + 3600, base + 7200, 60).points.map((p) => p.ts)).toEqual([base + 3700]); // `from` is included
    expect(store.getBand('KX-NONE', base, base + 7200, 60)).toEqual({ points: [], truncated: false });
  });

  it('reads at most the rows it is allowed, newest first, and says the oldest part is missing', () => {
    store.putBookSnapshots(Array.from({ length: 10 }, (_, i) => snap(T + i * 60, 1000 + i, 2000 + i)));
    const db = new DatabaseSync(path.join(tmp.dir, 'marketdata.db'), { readOnly: true });
    const cut = getBand(db, 'KX-A', T, T + 10_000, 1, 4);
    expect(cut.truncated).toBe(true);
    expect(cut.points.map((p) => p.bid)).toEqual([1006, 1007, 1008, 1009]); // the newest four
    const exact = getBand(db, 'KX-A', T, T + 10_000, 1, 10);
    expect(exact.truncated).toBe(false); // exactly as many as allowed, and nothing older
    expect(exact.points).toHaveLength(10);
    expect(getBand(db, 'KX-A', T, T + 10_000, 1, 9)).toMatchObject({ truncated: true });
    db.close();
  });

  it('reads in several pages when there are more rows than a page holds', () => {
    const rows = Array.from({ length: 4500 }, (_, i) => snap(T + i * 60, 1000 + (i % 50), 2000));
    for (let i = 0; i < rows.length; i += 1000) store.putBookSnapshots(rows.slice(i, i + 1000));
    const db = new DatabaseSync(path.join(tmp.dir, 'marketdata.db'), { readOnly: true });
    const whole = getBand(db, 'KX-A', T, T + 4500 * 60 + 1, 1); // one-minute bars, a snapshot a minute: every snapshot is a point
    db.close();
    expect(whole.truncated).toBe(false);
    expect(whole.points.map((p) => p.ts)).toEqual(rows.map((r) => r.ts)); // none twice, none lost, in order
  });

  it('leaves out a snapshot that cannot be decoded and takes an older one of its slot', () => {
    store.putBookSnapshots([snap(T, 1000, 2000), snap(T + 10, 1100, 2100), snap(T + 20, 1200, 2200), snap(T + 600, 5000, 6000)]);
    store.close();
    const raw = new DatabaseSync(path.join(tmp.dir, 'marketdata.db'));
    raw.prepare('UPDATE book_snapshots SET levels = ? WHERE ts = ?').run(new Uint8Array([1, 2, 3]), T + 20);
    raw.prepare('UPDATE book_snapshots SET levels = ? WHERE ts = ?').run(new Uint8Array([1, 2, 3]), T + 600);
    raw.close();
    const db = new DatabaseSync(path.join(tmp.dir, 'marketdata.db'), { readOnly: true });
    expect(getBand(db, 'KX-A', T, T + 1000, 1).points).toEqual([{ ts: T + 10, bid: 1100, ask: 2100 }]);
    db.close();
  });

  it('cuts the bars where the candles are cut: a daily bar is an Eastern day and a 4-hour bar starts at 00, 04, 08 ... Eastern', () => {
    // After the clocks go back (Nov 1 2026) Eastern is UTC-5: the Eastern day of Nov 10 runs from Nov 10 05:00 UTC to Nov 11 05:00 UTC.
    const utc = (d: number, h: number, m = 0) => Date.UTC(2026, 10, d, h, m) / 1000;
    store.putBookSnapshots([
      snap(utc(10, 4), 1000, 2000), // Nov 9, 23:00 Eastern: the previous Eastern day
      snap(utc(10, 6), 1100, 2100), // Nov 10, 01:00 Eastern
      snap(utc(11, 4), 1200, 2200), // Nov 10, 23:00 Eastern: the last of the Eastern day Nov 10
      snap(utc(11, 6), 1300, 2300), // Nov 11, 01:00 Eastern
    ]);
    const db = new DatabaseSync(path.join(tmp.dir, 'marketdata.db'), { readOnly: true });
    expect(getBand(db, 'KX-A', utc(10, 0), utc(12, 0), 1440).points.map((p) => p.bid)).toEqual([1000, 1200, 1300]); // not 1100 and 1300 as UTC days would give
    // 4-hour bars: 00:00-04:00 Eastern is 05:00-09:00 UTC; the snapshots at 06:00 UTC and 08:30 UTC share it, 09:30 UTC is the next
    store.putBookSnapshots([snap(utc(12, 6), 2000, 3000), snap(utc(12, 8, 30), 2100, 3100), snap(utc(12, 9, 30), 2200, 3200)]);
    const four = getBand(db, 'KX-A', utc(12, 0), utc(13, 0), 240).points;
    expect(four.map((p) => p.bid)).toEqual([2100, 2200]);
    db.close();
  });

  it('gives the same bars as working each row out alone, across clock-change days and for every timeframe (the bar is kept while rows fall in it)', async () => {
    const { barOpen } = await import('@improvedbroccoli/protocol');
    // from Oct 31 to Nov 3 2026 (the clocks go back on Nov 1) and Mar 7 to Mar 10 (they go forward on Mar 8), a snapshot every 47 minutes
    const rows: ReturnType<typeof snap>[] = [];
    for (const [start, end] of [[Date.UTC(2026, 9, 31) / 1000, Date.UTC(2026, 10, 3) / 1000], [Date.UTC(2026, 2, 7) / 1000, Date.UTC(2026, 2, 10) / 1000]] as const) {
      for (let ts = start; ts < end; ts += 47 * 60) rows.push(snap(ts, 1000 + (ts % 97), 2000));
    }
    for (let i = 0; i < rows.length; i += 500) store.putBookSnapshots(rows.slice(i, i + 500));
    const db = new DatabaseSync(path.join(tmp.dir, 'marketdata.db'), { readOnly: true });
    for (const period of [1, 5, 15, 30, 60, 120, 240, 360, 720, 1440] as const) {
      const expected = new Map<number, number>(); // the last snapshot of each bar, worked out row by row
      for (const r of rows) expected.set(barOpen(r.ts, period), r.ts);
      const got = getBand(db, 'KX-A', 0, Date.UTC(2027, 0, 1) / 1000, period).points.map((p) => p.ts);
      expect(got, `period ${period}`).toEqual([...expected.values()].sort((a, b) => a - b));
    }
    db.close();
  });

  it('refuses a period that is not one of the timeframes', () => {
    const db = new DatabaseSync(path.join(tmp.dir, 'marketdata.db'), { readOnly: true });
    for (const p of [0, -60, 1.5, NaN, 7, 61]) expect(() => getBand(db, 'KX-A', T, T + 1, p as never)).toThrow('bad period');
    db.close();
  });
});
