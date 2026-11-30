/**
 * The store's methods for the track record's snapshots: a duplicate is ignored, the series filter, the order, the
 * limit and its `truncated`, a payload that isn't JSON, the index the series read uses, and that the clean-up never deletes them.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keyText, type SnapshotRow } from '../track/snapshot-format';
import { DEFAULT_RETENTION } from './recorder-store';
import { MARKETDATA_FILE, MarketDataStore, SNAPSHOTS_FOR_SERIES_SQL } from './store';
import { READER_METHODS, WRITER_METHODS } from './rpc';
import { asyncApi } from './testing';
import { useTempDir } from '../test-support/temp-dir';

const tmp = useTempDir('improvedbroccoli-snap-');
let store: MarketDataStore | undefined;
beforeEach(async () => {
  store = await MarketDataStore.open(tmp.dir, 'production');
});
afterEach(() => {
  try {
    store?.close();
  } catch {
    /* closed by the test */
  }
});

const NOW = 1_800_000_000;
const DAY = 86_400;
const row = (event: string, series: string, horizonSec: number, closeTs: number, extra: Record<string, unknown> = {}): SnapshotRow => ({
  eventTicker: event,
  horizonSec,
  closeTs,
  source: 'quotes',
  takenTs: closeTs - horizonSec,
  payload: JSON.stringify({ v: 1, eventTicker: event, seriesTicker: series, horizonSec, closeTs, ...extra }),
});

describe('insertSnapshots', () => {
  it('adds new rows and ignores a key that is already there, keeping the first row', () => {
    const s = store!;
    const first = row('KXA-1', 'KXA', 60, NOW, { mark: 'first' });
    expect(s.insertSnapshots([first, row('KXA-1', 'KXA', 3600, NOW)])).toBe(2);
    // The same key again, with other contents and another taken time: not added, and the first stays.
    expect(s.insertSnapshots([{ ...first, takenTs: first.takenTs + 5, payload: row('KXA-1', 'KXA', 60, NOW, { mark: 'second' }).payload }])).toBe(0);
    expect(s.snapshotRows([first])).toEqual([first]);
    // A different close or event is a row of its own, and a repeat inside one call counts once.
    const other = row('KXA-1', 'KXA', 60, NOW + 600);
    expect(s.insertSnapshots([other, other, row('KXA-2', 'KXA', 60, NOW)])).toBe(2);
    expect(s.snapshotKeys()).toHaveLength(4);
    expect(s.insertSnapshots([])).toBe(0);
  });

  it('is all or nothing: a row the table refuses leaves none of the batch behind', () => {
    const s = store!;
    const bad = { ...row('KXA-9', 'KXA', 60, NOW), horizonSec: 'soon' as unknown as number };
    expect(() => s.insertSnapshots([row('KXA-8', 'KXA', 60, NOW), bad])).toThrow();
    expect(s.snapshotKeys()).toEqual([]);
  });
});

describe('snapshotsForSeries', () => {
  it("returns only that series' rows, newest close first, then the larger horizon first", () => {
    const s = store!;
    s.insertSnapshots([
      // The smaller horizon of the close goes in last, so the larger one first can only come from the ordering and not from the insert order.
      row('KXA-1', 'KXA', 3600, NOW),
      row('KXA-1', 'KXA', 60, NOW),
      row('KXA-2', 'KXA', 60, NOW + DAY),
      row('KXA-0', 'KXA', 86_400, NOW - DAY),
      row('KXB-1', 'KXB', 60, NOW + 5 * DAY),
    ]);
    const { rows, truncated } = s.snapshotsForSeries('KXA', 100);
    expect(truncated).toBe(false);
    expect(rows.map((r) => [r.eventTicker, r.horizonSec])).toEqual([['KXA-2', 60], ['KXA-1', 3600], ['KXA-1', 60], ['KXA-0', 86_400]]);
    expect(s.snapshotsForSeries('KXB', 100).rows.map((r) => r.eventTicker)).toEqual(['KXB-1']);
    expect(s.snapshotsForSeries('KXNONE', 100)).toEqual({ rows: [], truncated: false });
    // A series that is a prefix of another is not matched by it.
    expect(s.snapshotsForSeries('KX', 100).rows).toEqual([]);
  });

  it('does not match another series whose ticker extends this one (KXA against KXAB, and KXA against KXA-B)', () => {
    const s = store!;
    s.insertSnapshots([
      row('KXA-1', 'KXA', 60, NOW),
      row('KXAB-1', 'KXAB', 60, NOW + DAY),
      // Its event ticker begins with 'KXA-': only the exact series check keeps it out.
      row('KXA-B-1', 'KXA-B', 60, NOW + 2 * DAY),
      row('KXA-B-2', 'KXA-B', 60, NOW + 3 * DAY),
      // The payload decides, not the ticker: an event whose payload names another series is that series' row, and not KXA's.
      row('KXA-3', 'KXOTHER', 60, NOW + 4 * DAY),
    ]);
    expect(s.snapshotsForSeries('KXA', 100).rows.map((r) => r.eventTicker)).toEqual(['KXA-1']);
    expect(s.snapshotsForSeries('KXAB', 100).rows.map((r) => r.eventTicker)).toEqual(['KXAB-1']);
    expect(s.snapshotsForSeries('KXA-B', 100).rows.map((r) => r.eventTicker)).toEqual(['KXA-B-2', 'KXA-B-1']);
    expect(s.snapshotsForSeries('KXOTHER', 100).rows.map((r) => r.eventTicker)).toEqual(['KXA-3']);
  });

  it("finds a series' rows whatever their event ticker: it does not begin with the series, or is the series itself", () => {
    const s = store!;
    s.insertSnapshots([
      row('KXA', 'KXA', 60, NOW), // a one-off series whose event ticker is the series ticker
      row('KXA-1', 'KXA', 60, NOW + DAY),
      row('EVENT-WITHOUT-PREFIX', 'KXA', 60, NOW + 2 * DAY), // a series that drops its KX in its events' tickers
      row('KXAB-1', 'KXAB', 60, NOW + 3 * DAY), // another series
      { ...row('KXA-2', 'KXA', 60, NOW + 4 * DAY), payload: '{"seriesTi' }, // not JSON: no series
      { ...row('KXA-3', 'KXA', 60, NOW + 5 * DAY), payload: JSON.stringify({ v: 1 }) }, // valid, but names no series
    ]);
    expect(s.snapshotsForSeries('KXA', 100).rows.map((r) => r.eventTicker)).toEqual(['EVENT-WITHOUT-PREFIX', 'KXA-1', 'KXA']);
    expect(s.snapshotsForSeries('KXAB', 100).rows.map((r) => r.eventTicker)).toEqual(['KXAB-1']);
  });

  it('uses the series index, with no scan of the table and, for the order it asks, no separate sort', () => {
    const s = store!;
    s.insertSnapshots([row('KXA-1', 'KXA', 60, NOW)]);
    const db = new DatabaseSync(tmp.file(MARKETDATA_FILE), { readOnly: true });
    try {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${SNAPSHOTS_FOR_SERIES_SQL}`).all('KXA', 10) as { detail: string }[]).map((r) => r.detail);
      expect(plan.some((d) => /USING INDEX distribution_snapshots_series/.test(d))).toBe(true);
      expect(plan.some((d) => /^SCAN/.test(d))).toBe(false);
      expect(plan.some((d) => /TEMP B-TREE/.test(d))).toBe(false);
    } finally {
      db.close();
    }
  });

  it('gives at most `limit` rows and says when there were more', () => {
    const s = store!;
    s.insertSnapshots([1, 2, 3, 4, 5].map((n) => row(`KXA-${n}`, 'KXA', 60, NOW + n * DAY)));
    const three = s.snapshotsForSeries('KXA', 3);
    expect(three.truncated).toBe(true);
    expect(three.rows.map((r) => r.eventTicker)).toEqual(['KXA-5', 'KXA-4', 'KXA-3']); // the newest ones are kept
    expect(s.snapshotsForSeries('KXA', 5)).toMatchObject({ truncated: false });
    expect(s.snapshotsForSeries('KXA', 5).rows).toHaveLength(5);
    expect(s.snapshotsForSeries('KXA', 4).truncated).toBe(true);
    expect(s.snapshotsForSeries('KXA', 0)).toEqual({ rows: [], truncated: true });
  });

  it('rows of one close and one horizon come newest insert first', () => {
    const s = store!;
    for (const n of [1, 2, 3]) s.insertSnapshots([row(`KXA-${n}`, 'KXA', 60, NOW)]);
    expect(s.snapshotsForSeries('KXA', 10).rows.map((r) => r.eventTicker)).toEqual(['KXA-3', 'KXA-2', 'KXA-1']);
  });

  it('a limit that is negative or has a fraction is read as a whole number of at least 0', () => {
    const s = store!;
    s.insertSnapshots([1, 2, 3].map((n) => row(`KXA-${n}`, 'KXA', 60, NOW + n * DAY)));
    expect(s.snapshotsForSeries('KXNONE', -1)).toEqual({ rows: [], truncated: false });
    expect(s.snapshotsForSeries('KXA', -1)).toMatchObject({ rows: [], truncated: true });
    const fraction = s.snapshotsForSeries('KXA', 2.5);
    expect(fraction.rows.map((r) => r.eventTicker)).toEqual(['KXA-3', 'KXA-2']);
    expect(fraction.truncated).toBe(true);
  });

  it('a payload that is not JSON is passed over, and does not fail the query', () => {
    const s = store!;
    s.insertSnapshots([row('KXA-1', 'KXA', 60, NOW), { ...row('KXA-2', 'KXA', 60, NOW + DAY), payload: '{"seriesTi' }]);
    expect(s.snapshotsForSeries('KXA', 10).rows.map((r) => r.eventTicker)).toEqual(['KXA-1']);
    // It is still a row of the table: its key is listed, so the file's reconciliation sees it.
    expect(s.snapshotKeys()).toHaveLength(2);
  });
});

describe('snapshotKeys and snapshotRows', () => {
  it('lists every key, and gives the rows asked for in the order asked, none for a key it lacks', () => {
    const s = store!;
    const a = row('KXA-1', 'KXA', 60, NOW);
    const b = row('KXA-2', 'KXA', 60, NOW + DAY);
    const c = row('KXB-1', 'KXB', 3600, NOW);
    s.insertSnapshots([a, b, c]);
    expect(new Set(s.snapshotKeys().map(keyText))).toEqual(new Set([a, b, c].map(keyText)));
    expect(s.snapshotKeys()[0]).toEqual({ eventTicker: 'KXA-1', horizonSec: 60, closeTs: NOW, source: 'quotes' });
    const missing = { eventTicker: 'KXZ-1', horizonSec: 60, closeTs: NOW, source: 'quotes' as const };
    expect(s.snapshotRows([c, missing, a])).toEqual([c, a]);
    expect(s.snapshotRows([])).toEqual([]);
  });

  it('a row is found by the whole key: event, horizon and close, and only among the quotes rows', () => {
    const s = store!;
    // A row of another source with the same key goes in first, so a lookup that ignored the source would meet it first.
    const db = new DatabaseSync(tmp.file(MARKETDATA_FILE));
    try {
      db.prepare("INSERT INTO distribution_snapshots (event_ticker, horizon_seconds, close_ts, source, taken_ts, payload) VALUES ('KXA-1', 60, ?, 'percentiles', 1, 'other')").run(NOW);
    } finally {
      db.close();
    }
    const rows = [3600, 60].flatMap((h) => [NOW, NOW + DAY].map((c) => row('KXA-1', 'KXA', h, c, { mark: `${h}/${c}` })));
    s.insertSnapshots(rows);
    for (const r of rows) expect(s.snapshotRows([r])).toEqual([r]);
    expect(s.snapshotRows([{ eventTicker: 'KXA-1', horizonSec: 60, closeTs: NOW + 7, source: 'quotes' }])).toEqual([]);
    expect(s.snapshotRows([{ eventTicker: 'KXA-1', horizonSec: 61, closeTs: NOW, source: 'quotes' }])).toEqual([]);
  });

  it('a row of another source in the table is not listed or read', () => {
    const s = store!;
    s.insertSnapshots([row('KXA-1', 'KXA', 60, NOW)]);
    const db = new DatabaseSync(tmp.file(MARKETDATA_FILE));
    try {
      db.prepare("INSERT INTO distribution_snapshots (event_ticker, horizon_seconds, close_ts, source, taken_ts, payload) VALUES ('KXA-1', 60, ?, 'percentiles', ?, ?)")
        .run(NOW, NOW, JSON.stringify({ seriesTicker: 'KXA' }));
    } finally {
      db.close();
    }
    expect(s.snapshotKeys()).toHaveLength(1);
    expect(s.snapshotsForSeries('KXA', 10).rows).toHaveLength(1);
  });
});

describe('the worker boundary and the clean-up', () => {
  it('the write is served by the writer worker and the three reads by the reader worker', () => {
    expect(WRITER_METHODS).toContain('insertSnapshots');
    for (const m of ['snapshotsForSeries', 'snapshotKeys', 'snapshotRows'] as const) {
      expect(READER_METHODS).toContain(m);
      expect(WRITER_METHODS).not.toContain(m);
    }
    expect(READER_METHODS).not.toContain('insertSnapshots');
  });

  it('the methods are reachable through the store API the core sees (and the right worker serves each)', async () => {
    const api = asyncApi(store!);
    const r = row('KXA-1', 'KXA', 60, NOW);
    expect(await api.insertSnapshots([r])).toBe(1);
    expect(await api.snapshotKeys()).toHaveLength(1);
    expect(await api.snapshotRows([r])).toEqual([r]);
    expect((await api.snapshotsForSeries('KXA', 5)).rows).toEqual([r]);
  });

  it('the retention step never deletes a snapshot, however old', () => {
    const s = store!;
    // Something the clean-up does delete, so the step is known to have run.
    // (A recent trade too: the step does nothing when the newest data is a month older than the clock.)
    const trade = (tradeId: string, ts: number) => ({ ticker: 'KXA-1-T50', tradeId, ts, tsMs: null, yesPrice: 4000, count: 1, takerSide: null });
    s.putTrades([trade('old', NOW - 400 * DAY), trade('recent', NOW - 60)]); // the recent one inside the hour the clean-up keeps
    s.insertSnapshots([row('KXA-0', 'KXA', 60, NOW - 800 * DAY), row('KXA-1', 'KXA', 60, NOW - 2 * DAY)]);
    let deleted = 0;
    for (let i = 0; i < 100; i++) {
      const r = s.runRetentionStep(NOW, DEFAULT_RETENTION);
      deleted += r.tradesDeleted;
      if (!r.more) break;
    }
    expect(deleted).toBe(1);
    expect(s.snapshotKeys()).toHaveLength(2);
    expect(s.snapshotsForSeries('KXA', 10).rows).toHaveLength(2);
  });
});
