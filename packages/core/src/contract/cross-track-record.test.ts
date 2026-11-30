import { FakeCore, TRACK_RECORD_UNAVAILABLE, TRACK_STORAGE_DOWN, trackOutcome, trackSnapshot } from '@improvedbroccoli/fake-core/core';
import { MAX_TRACK_SNAPSHOTS, type CoreToUi, type TrackOutcome, type TrackSnapshot } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { DataChannel } from '../data-channel';
import { dropped, failures, idle, NOW, reply, sent, services, store, useChannelFixture } from '../data-channel-test-support';
import { market as kalshiMarket } from '../kalshi/fixtures';
import type { CountedList, Market } from '../kalshi/types';
import { MAX_OUTCOME_PAGES, type OutcomesClient } from '../track/outcomes';
import { toRow, type SnapshotRow } from '../track/snapshot-format';
import { createTrackRecordReader, type TrackRecordReaderDeps } from '../track/track-record-reader';
import { shapeDifference } from './shape';

// The cross-check of the Track record panel's read (KaDesk's decision 62 point 4): `track-record`. The real `DataChannel` with the real
// `createTrackRecordReader` over the real store (the channel fixture's SQLite store in a temp folder, its rows written by the snapshot
// format's `toRow`, so the store's own order and limit apply) and a stand-in Kalshi for the outcomes (its live and historical tiers of
// settled markets, parsed as the real client parses them), beside the fake core (packages/fake-core, `FakeTrackRecord`) given the
// same snapshots and the outcomes Kalshi would give. Both are sent the same window messages; each pair of replies must have the same
// shape (shape.ts) and the same values: the snapshots in the store's order, the outcomes, the flags. Synthetic data only.

useChannelFixture();

const SERIES = 'KXSYNTRACK';
const HOUR = 3600;
const DAY = 86400;
const ev = (suffix: string): string => `${SERIES}-${suffix}`;

const iso = (ts: number): string => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');

const counted = (markets: Market[]): CountedList<Market> => Object.assign([...markets], { skipped: 0 });

/** A settled market as Kalshi's lists give it, parsed by the real parser: its result and expiration value as Kalshi writes them. */
function settledMarket(ticker: string, eventTicker: string, result: string, expirationValue: string, closeTs: number): Market {
  return kalshiMarket({
    ticker,
    event_ticker: eventTicker,
    status: 'finalized',
    result,
    expiration_value: expirationValue,
    close_time: iso(closeTs),
    settlement_ts: iso(closeTs + 600),
  });
}

interface Kalshi {
  /** The live tier's settled markets (filtered by the series and `min_settled_ts`, as Kalshi filters them), in its list's order. */
  live: Market[];
  /** The historical tier's markets, answered by ticker. */
  historical: Market[];
  /** Empty pages the live tier gives after its markets (to reach the reader's page cap). */
  extraLivePages: number;
  /** Thrown by either tier's first request. */
  fail: Error | null;
  calls: Array<{ tier: 'live' | 'historical'; minSettledTs?: number; tickers?: string[] }>;
}

interface Rig {
  channel: DataChannel;
  fake: { core: FakeCore; out: CoreToUi[] };
  kalshi: Kalshi;
  /** What the reader logged (a non-zero `skipped`). */
  logs: string[];
  both(message: { id: number } & Record<string, unknown>): Promise<{ real: CoreToUi; fake: CoreToUi }>;
}

function rig(over: { store?: TrackRecordReaderDeps['store'] } = {}): Rig {
  const kalshi: Kalshi = { live: [], historical: [], extraLivePages: 0, fail: null, calls: [] };
  const client: OutcomesClient = {
    markets: async function* (q) {
      kalshi.calls.push({ tier: 'live', ...(q.minSettledTs === undefined ? {} : { minSettledTs: q.minSettledTs }) });
      if (kalshi.fail) throw kalshi.fail;
      yield counted(
        kalshi.live.filter(
          (m) => (q.seriesTicker === undefined || m.eventTicker.startsWith(`${q.seriesTicker}-`)) && (q.minSettledTs === undefined || (m.settlementTs !== null && m.settlementTs >= q.minSettledTs)),
        ),
      );
      for (let i = 0; i < kalshi.extraLivePages; i++) yield counted([]);
    },
    historicalMarkets: async function* (q) {
      kalshi.calls.push({ tier: 'historical', ...(q.tickers === undefined ? {} : { tickers: [...q.tickers] }) });
      if (kalshi.fail) throw kalshi.fail;
      yield counted(kalshi.historical.filter((m) => q.tickers?.includes(m.ticker)));
    },
  };
  const logs: string[] = [];
  // The real store by default, read asynchronously as the core reads it through the storage worker.
  const realStore: TrackRecordReaderDeps['store'] = { snapshotsForSeries: async (series, limit) => store.snapshotsForSeries(series, limit) };
  const reader = createTrackRecordReader({ store: over.store ?? realStore, client, now: () => NOW, log: (l) => logs.push(l) });
  const channel = new DataChannel({ send: (m) => sent.push(m), services: () => services, trackRecord: reader, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
  const out: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => out.push(m), now: () => NOW * 1000 });
  return {
    channel,
    fake: { core, out },
    kalshi,
    logs,
    async both(message) {
      channel.handle(message);
      core.receive(message);
      const real = await reply(message.id);
      const fake = out.find((m) => 'id' in m && m.id === message.id);
      if (fake === undefined) throw new Error(`the fake core sent nothing for ${message.id}`);
      return { real, fake };
    },
  };
}

/** Fails with the pair's name and the first path that differs in shape. */
function expectSameShape(pair: string, real: unknown, fake: unknown): void {
  expect(shapeDifference(real, fake), `the pair "${pair}": real vs fake`).toBeUndefined();
}

/** Writes the snapshots to the real store in this order (the order is the rows' ids, the store's last tie-break). */
function storeSnapshots(snapshots: TrackSnapshot[]): void {
  expect(store.insertSnapshots(snapshots.map(toRow))).toBe(snapshots.length);
}

type Result = Extract<CoreToUi, { type: 'track-record-result' }>;
const result = (m: CoreToUi): Result => {
  if (m.type !== 'track-record-result') throw new Error(`not a track-record-result: ${JSON.stringify(m)}`);
  return m;
};
const keys = (m: CoreToUi): string[] => result(m).snapshots.map((s) => `${s.eventTicker.slice(SERIES.length + 1)}@${s.horizonSec}`);

const req = (id: number, seriesTicker = SERIES) => ({ type: 'track-record', id, seriesTicker });

// The series' events, by how long ago they closed (NOW is the cores' clock). Each has snapshots at a day and an hour before its close.
const C_OLD = NOW - 3 * DAY; // OLD and TWIN share it: within a close and a horizon, the store's order is the row added last first
const C_HIST = NOW - 2 * DAY; // its markets only in Kalshi's historical tier
const C_NOTOBS = NOW - DAY; // only a "not observed" snapshot, so no market tickers: found in the live tier only
const C_MOVED_FIRST = NOW - 3 * HOUR; // MOVED's close as first recorded, long enough ago...
const C_MOVED_LATER = NOW - 1200; // ...and as later recorded (Kalshi moved it): the latest close counts, so it isn't asked about yet
const C_EDGE = NOW - HOUR; // exactly the settle margin ago: asked about
const C_RECENT = NOW - 1800; // closed half an hour ago: not asked about, though Kalshi already lists its results

/** The stored snapshots, in the order they were added (not the store's order). */
const SNAPSHOTS: TrackSnapshot[] = [
  trackSnapshot({ eventTicker: ev('OLD'), closeTs: C_OLD, horizonSec: HOUR }),
  trackSnapshot({ eventTicker: ev('RECENT'), closeTs: C_RECENT, horizonSec: HOUR }),
  trackSnapshot({ eventTicker: ev('TWIN'), closeTs: C_OLD, horizonSec: DAY }),
  trackSnapshot({ eventTicker: ev('HIST'), closeTs: C_HIST, horizonSec: DAY, proof: { kind: 'not-proven', reason: 'a gap in the strikes' }, method: 'quotes', distribution: null }),
  trackSnapshot({ eventTicker: ev('MOVED'), closeTs: C_MOVED_FIRST, horizonSec: DAY }),
  trackSnapshot({ eventTicker: ev('EDGE'), closeTs: C_EDGE, horizonSec: HOUR, takenTs: C_EDGE - HOUR + 2, requestedAtMs: (C_EDGE - HOUR) * 1000 + 250 }),
  trackSnapshot({ eventTicker: ev('OLD'), closeTs: C_OLD, horizonSec: DAY }),
  trackSnapshot({ eventTicker: ev('NOTOBS'), closeTs: C_NOTOBS, horizonSec: HOUR, observed: false, notObservedReason: 'read-failed' }),
  trackSnapshot({ eventTicker: ev('HIST'), closeTs: C_HIST, horizonSec: HOUR }),
  trackSnapshot({ eventTicker: ev('TWIN'), closeTs: C_OLD, horizonSec: HOUR }),
  trackSnapshot({ eventTicker: ev('MOVED'), closeTs: C_MOVED_LATER, horizonSec: HOUR }),
  trackSnapshot({
    eventTicker: ev('EDGE'),
    closeTs: C_EDGE,
    horizonSec: DAY,
    markets: [
      { ticker: `${ev('EDGE')}-A`, strikeLo: null, strikeHi: 50, yesBid: null, yesAsk: 300, probability: 0.02 },
      { ticker: `${ev('EDGE')}-B`, strikeLo: 50, strikeHi: null, yesBid: 9700, yesAsk: null, probability: 0.98 },
    ],
  }),
];

/** The store's order (close DESC, horizon DESC, id DESC), worked out by hand from the list above. */
const STORE_ORDER = ['MOVED@3600', 'RECENT@3600', 'EDGE@86400', 'EDGE@3600', 'MOVED@86400', 'NOTOBS@3600', 'HIST@86400', 'HIST@3600', 'OLD@86400', 'TWIN@86400', 'TWIN@3600', 'OLD@3600'];

/** What Kalshi has settled: OLD, EDGE, NOTOBS, RECENT and MOVED in the live tier, HIST in the historical one; TWIN not settled. */
function setKalshi(k: Kalshi): void {
  k.live = [
    settledMarket(`${ev('RECENT')}-A`, ev('RECENT'), 'no', '61', C_RECENT),
    settledMarket(`${ev('RECENT')}-B`, ev('RECENT'), 'yes', '61', C_RECENT),
    settledMarket(`${ev('OLD')}-A`, ev('OLD'), 'no', '60', C_OLD),
    settledMarket(`${ev('OLD')}-B`, ev('OLD'), 'yes', '60', C_OLD),
    // A voided market (no result) and two values that disagree: no settled value.
    settledMarket(`${ev('EDGE')}-A`, ev('EDGE'), '', '70', C_EDGE),
    settledMarket(`${ev('EDGE')}-B`, ev('EDGE'), 'yes', '71', C_EDGE),
    settledMarket(`${ev('NOTOBS')}-X`, ev('NOTOBS'), 'yes', '5', C_NOTOBS),
    settledMarket(`${ev('MOVED')}-A`, ev('MOVED'), 'yes', '40', C_MOVED_FIRST),
    settledMarket(`${ev('MOVED')}-B`, ev('MOVED'), 'no', '40', C_MOVED_FIRST),
    // Another series' market in the same list: Kalshi's series filter leaves it out.
    settledMarket('KXOTHER-OLD-A', 'KXOTHER-OLD', 'yes', '1', C_OLD),
  ];
  k.historical = [settledMarket(`${ev('HIST')}-A`, ev('HIST'), 'yes', '42.5', C_HIST), settledMarket(`${ev('HIST')}-B`, ev('HIST'), 'no', '42.5', C_HIST)];
}

/** The same outcomes for the fake core, written out by hand (not read back from the real answer), in an order of their own. */
const FAKE_OUTCOMES: TrackOutcome[] = [
  trackOutcome({ eventTicker: ev('OLD') }), // -A no, -B yes, 60
  trackOutcome({ eventTicker: ev('RECENT'), settledValue: 61 }),
  trackOutcome({ eventTicker: ev('HIST'), settledValue: 42.5, markets: [{ ticker: `${ev('HIST')}-A`, result: 'yes' }, { ticker: `${ev('HIST')}-B`, result: 'no' }] }),
  trackOutcome({ eventTicker: ev('MOVED'), settledValue: 40, markets: [{ ticker: `${ev('MOVED')}-A`, result: 'yes' }, { ticker: `${ev('MOVED')}-B`, result: 'no' }] }),
  trackOutcome({ eventTicker: ev('EDGE'), settledValue: null, markets: [{ ticker: `${ev('EDGE')}-A`, result: null }, { ticker: `${ev('EDGE')}-B`, result: 'yes' }] }),
  trackOutcome({ eventTicker: ev('NOTOBS'), settledValue: 5, markets: [{ ticker: `${ev('NOTOBS')}-X`, result: 'yes' }] }),
];

function setUp(r: Rig, outcomesRead?: 'read' | 'partial' | 'failed'): void {
  storeSnapshots(SNAPSHOTS);
  setKalshi(r.kalshi);
  r.fake.core.trackRecord.set(SERIES, { snapshots: SNAPSHOTS, outcomes: FAKE_OUTCOMES, ...(outcomesRead === undefined ? {} : { outcomesRead }) });
}

describe('track-record, real core against the fake core', () => {
  it('a series with no stored snapshots: none, no outcomes, read, and Kalshi not asked; the same reply', async () => {
    const r = rig();
    setKalshi(r.kalshi);
    const { real, fake } = await r.both(req(1));
    expectSameShape('track-record (none)', real, fake);
    expect(real).toEqual({ type: 'track-record-result', id: 1, seriesTicker: SERIES, snapshots: [], truncated: false, skipped: 0, outcomes: [], outcomesRead: 'read' });
    expect(fake).toEqual(real);
    expect(r.kalshi.calls).toEqual([]);
    await idle(r.channel);
  });

  it("snapshots at two horizons for several events, in the store's order, with the outcomes of the events that have had time to settle: alike in shape and in every value", async () => {
    const r = rig();
    setUp(r);
    const { real, fake } = await r.both(req(2));
    expectSameShape('track-record', real, fake);
    const got = result(real);
    expect(got).toMatchObject({ id: 2, seriesTicker: SERIES, truncated: false, skipped: 0, outcomesRead: 'read' });
    // The store's order: the latest close first, then the longer horizon, then the row added last.
    expect(keys(real)).toEqual(STORE_ORDER);
    // Each snapshot comes back as it was stored (written by the format, read back through its parser).
    const byKey = new Map(SNAPSHOTS.map((s) => [`${s.eventTicker}@${s.horizonSec}@${s.closeTs}`, s]));
    expect(got.snapshots).toEqual(got.snapshots.map((s) => byKey.get(`${s.eventTicker}@${s.horizonSec}@${s.closeTs}`)));
    // Outcomes only for the events whose latest close is an hour or more ago (MOVED's moved close and RECENT are too recent), in the
    // order the events first appear; TWIN is asked about but Kalshi has nothing settled for it, so it has none.
    expect(got.outcomes.map((o) => [o.eventTicker.slice(SERIES.length + 1), o.settledValue])).toEqual([['EDGE', null], ['NOTOBS', 5], ['HIST', 42.5], ['OLD', 60]]);
    expect(got.outcomes.find((o) => o.eventTicker === ev('EDGE'))!.markets).toEqual([{ ticker: `${ev('EDGE')}-A`, result: null }, { ticker: `${ev('EDGE')}-B`, result: 'yes' }]);
    expect(fake).toEqual(real);
    // The stand-in Kalshi was read once in each tier: the historical one for the markets the live one didn't give (HIST's, TWIN's).
    expect(r.kalshi.calls.map((c) => c.tier)).toEqual(['live', 'historical']);
    expect(r.kalshi.calls[1]!.tickers).toEqual([`${ev('HIST')}-A`, `${ev('HIST')}-B`, `${ev('TWIN')}-A`, `${ev('TWIN')}-B`]);
    await idle(r.channel);
  });

  it('stored rows that cannot be read are left out and counted (`skipped`); a row that is not JSON never reaches the reader', async () => {
    const r = rig();
    const good = trackSnapshot({ eventTicker: ev('OLD'), closeTs: C_OLD, horizonSec: HOUR });
    const damaged = (eventTicker: string, payload: unknown): SnapshotRow => ({ eventTicker, horizonSec: HOUR, closeTs: C_OLD, source: 'quotes', takenTs: C_OLD - HOUR, payload: JSON.stringify(payload) });
    expect(
      store.insertSnapshots([
        toRow(good),
        // A format the reader doesn't know.
        damaged(ev('BADV'), { ...trackSnapshot({ eventTicker: ev('BADV'), closeTs: C_OLD }), v: 2 }),
        // A price over a dollar.
        damaged(ev('BADP'), { ...trackSnapshot({ eventTicker: ev('BADP'), closeTs: C_OLD }), markets: [{ ticker: `${ev('BADP')}-A`, strikeLo: null, strikeHi: null, yesBid: 20_000, yesAsk: null, probability: null }] }),
        // Not JSON: the store reads the series out of the payload, so it never matches a series.
        { eventTicker: ev('BADJ'), horizonSec: HOUR, closeTs: C_OLD, source: 'quotes', takenTs: C_OLD - HOUR, payload: `{"seriesTicker":"${SERIES}"` },
      ]),
    ).toBe(4);
    setKalshi(r.kalshi);
    r.fake.core.trackRecord.set(SERIES, { snapshots: [good], outcomes: [trackOutcome({ eventTicker: ev('OLD') })], skipped: 2 });
    const { real, fake } = await r.both(req(3));
    expectSameShape('track-record (skipped)', real, fake);
    expect(result(real)).toMatchObject({ skipped: 2, truncated: false, outcomesRead: 'read' });
    expect(keys(real)).toEqual(['OLD@3600']);
    expect(result(real).outcomes.map((o) => o.eventTicker)).toEqual([ev('OLD')]);
    expect(fake).toEqual(real);
    expect(r.logs).toEqual([`track record ${SERIES}: 2 stored rows could not be read and were left out`]);
    await idle(r.channel);
  });

  it(`more stored snapshots than ${MAX_TRACK_SNAPSHOTS}: the newest ${MAX_TRACK_SNAPSHOTS} and \`truncated\`, alike`, async () => {
    const r = rig();
    // Two long-past events with many horizons each (a horizon per minute), one more than the cap in all.
    const newer = 1_700_100_000;
    const older = 1_700_000_000;
    const many: TrackSnapshot[] = [];
    for (let i = 1; i <= 2500; i++) many.push(trackSnapshot({ eventTicker: ev('NEWER'), closeTs: newer, horizonSec: 60 * i }));
    for (let i = 1; i <= MAX_TRACK_SNAPSHOTS + 1 - 2500; i++) many.push(trackSnapshot({ eventTicker: ev('OLDER'), closeTs: older, horizonSec: 60 * i }));
    storeSnapshots(many);
    r.kalshi.live = [settledMarket(`${ev('NEWER')}-A`, ev('NEWER'), 'no', '55', newer), settledMarket(`${ev('NEWER')}-B`, ev('NEWER'), 'yes', '55', newer)];
    r.kalshi.historical = [settledMarket(`${ev('OLDER')}-A`, ev('OLDER'), 'yes', '10', older), settledMarket(`${ev('OLDER')}-B`, ev('OLDER'), 'no', '10', older)];
    r.fake.core.trackRecord.set(SERIES, {
      snapshots: many,
      outcomes: [
        trackOutcome({ eventTicker: ev('OLDER'), settledValue: 10, markets: [{ ticker: `${ev('OLDER')}-A`, result: 'yes' }, { ticker: `${ev('OLDER')}-B`, result: 'no' }] }),
        trackOutcome({ eventTicker: ev('NEWER'), settledValue: 55 }),
      ],
    });
    const { real, fake } = await r.both(req(4));
    expectSameShape('track-record (truncated)', real, fake);
    const got = result(real);
    expect(got.truncated).toBe(true);
    expect(got.snapshots).toHaveLength(MAX_TRACK_SNAPSHOTS);
    // The one left out is the last in the store's order: the older close's shortest horizon.
    expect(keys(real)[0]).toBe(`NEWER@${60 * 2500}`);
    expect(keys(real).at(-1)).toBe('OLDER@120');
    expect(got.outcomes.map((o) => [o.eventTicker, o.settledValue])).toEqual([[ev('NEWER'), 55], [ev('OLDER'), 10]]);
    expect(fake).toEqual(real);
    await idle(r.channel);
  });

  it("an outcomes read that fails: the snapshots still go out, no outcomes, `failed`; the fake core's answer is the same", async () => {
    const r = rig();
    setUp(r, 'failed');
    r.kalshi.fail = new Error('fetch failed');
    const { real, fake } = await r.both(req(5));
    expectSameShape('track-record (outcomes failed)', real, fake);
    expect(result(real)).toMatchObject({ outcomes: [], outcomesRead: 'failed', truncated: false, skipped: 0 });
    expect(keys(real)).toEqual(STORE_ORDER);
    expect(fake).toEqual(real);
    await idle(r.channel);
  });

  it("an outcomes read that stops at the live tier's page cap with a market still not found: `partial`, the outcomes found so far; alike", async () => {
    const r = rig();
    setUp(r, 'partial');
    // The live tier gives its markets and then more empty pages than the cap: the reader stops at the cap, and TWIN's markets (asked of
    // the historical tier too) are never found, so the part not read could have held them.
    r.kalshi.extraLivePages = MAX_OUTCOME_PAGES + 5;
    const { real, fake } = await r.both(req(6));
    expectSameShape('track-record (partial)', real, fake);
    expect(result(real)).toMatchObject({ outcomesRead: 'partial', truncated: false, skipped: 0 });
    expect(keys(real)).toEqual(STORE_ORDER);
    expect(result(real).outcomes.map((o) => o.eventTicker)).toEqual([ev('EDGE'), ev('NOTOBS'), ev('HIST'), ev('OLD')]);
    expect(fake).toEqual(real);
    await idle(r.channel);
  });

  it('no event has had time to settle: Kalshi is not asked, so it cannot fail or stop short, and the read is `read`; the fake set to `failed` or `partial` answers the same', async () => {
    const r = rig();
    const recent = SNAPSHOTS.filter((s) => s.eventTicker === ev('RECENT') || s.eventTicker === ev('MOVED'));
    storeSnapshots(recent);
    setKalshi(r.kalshi);
    r.kalshi.fail = new Error('fetch failed');
    for (const [id, outcomesRead] of [
      [7, 'failed'],
      [8, 'partial'],
    ] as const) {
      r.fake.core.trackRecord.set(SERIES, { snapshots: recent, outcomes: FAKE_OUTCOMES, outcomesRead });
      const { real, fake } = await r.both(req(id));
      expectSameShape(`track-record (nothing to ask, ${outcomesRead})`, real, fake);
      expect(result(real)).toMatchObject({ outcomes: [], outcomesRead: 'read' });
      expect(keys(real)).toEqual(['MOVED@3600', 'RECENT@3600', 'MOVED@86400']);
      expect(fake, outcomesRead).toEqual(real);
    }
    expect(r.kalshi.calls).toEqual([]);
    await idle(r.channel);
  });

  it('a snapshot stored twice under its key (event, horizon, close): the store keeps the first, and so does the fake core', async () => {
    const r = rig();
    const first = trackSnapshot({ eventTicker: ev('OLD'), closeTs: C_OLD, horizonSec: HOUR });
    const again = trackSnapshot({ eventTicker: ev('OLD'), closeTs: C_OLD, horizonSec: HOUR, takenTs: C_OLD - HOUR + 30, method: 'quotes', distribution: null });
    const other = trackSnapshot({ eventTicker: ev('OLD'), closeTs: C_OLD, horizonSec: DAY });
    expect(store.insertSnapshots([toRow(first), toRow(other), toRow(again)])).toBe(2);
    setKalshi(r.kalshi);
    r.fake.core.trackRecord.set(SERIES, { snapshots: [first, other, again], outcomes: FAKE_OUTCOMES });
    const { real, fake } = await r.both(req(9));
    expectSameShape('track-record (a key twice)', real, fake);
    expect(result(real).snapshots).toEqual([other, first]);
    expect(fake).toEqual(real);
    await idle(r.channel);
  });
});

describe('a refusal, real core against the fake core', () => {
  it('a core with no track record service refuses with its own words, `TRACK_RECORD_UNAVAILABLE`: the same reply, no code', async () => {
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, onDrop: (d) => dropped.push(d), onFailure: (f) => failures.push(f) });
    const out: CoreToUi[] = [];
    const core = new FakeCore({ send: (m) => out.push(m), now: () => NOW * 1000 });
    core.trackRecord.failNext = TRACK_RECORD_UNAVAILABLE;
    c.handle(req(20));
    core.receive(req(20));
    const real = await reply(20);
    expect(real).toEqual({ type: 'error', id: 20, message: 'the track record is not available' });
    expect(out.find((m) => 'id' in m && m.id === 20)).toEqual(real);
    await idle(c);
  });

  it("a store that can't be read (the storage worker down) refuses with `TRACK_STORAGE_DOWN`'s words: the same reply, no code", async () => {
    const r = rig({ store: { snapshotsForSeries: () => Promise.reject(new Error('storage is unavailable')) } });
    setKalshi(r.kalshi);
    r.fake.core.trackRecord.failNext = TRACK_STORAGE_DOWN;
    const { real, fake } = await r.both(req(21));
    expect(real).toEqual({ type: 'error', id: 21, message: 'storage is not running' });
    expect(fake).toEqual(real);
    expect(r.kalshi.calls).toEqual([]);
    // The fake's refusal is for the next request only; the next is answered again.
    expect(r.fake.core.trackRecord.failNext).toBeNull();
    await idle(r.channel);
  });

  it('the fake core keeps the request it was sent, as the test built it', async () => {
    const r = rig();
    setUp(r);
    const m = req(30);
    await r.both(m);
    expect(r.fake.core.received).toEqual([m]);
    await idle(r.channel);
  });
});
