import { MAX_TRACK_SNAPSHOTS, type TrackSnapshot } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import type { MarketQuery } from '../kalshi/client';
import type { CountedList, Market } from '../kalshi/types';
import { Priority } from '../kalshi/rate-limiter';
import { MAX_OUTCOME_PAGES, type OutcomesClient } from './outcomes';
import { createTrackRecordReader, SETTLE_MARGIN_SEC } from './track-record-reader';

const NOW = 2_000_000;

const snap = (eventTicker: string, closeTs: number, horizonSec: number): TrackSnapshot => ({
  v: 1,
  eventTicker,
  seriesTicker: 'KXS',
  horizonSec,
  closeTs,
  takenTs: closeTs - horizonSec,
  requestedAtMs: (closeTs - horizonSec) * 1000,
  observed: true,
  notObservedReason: null,
  proof: { kind: 'proven' },
  method: 'power',
  markets: [{ ticker: `${eventTicker}-A`, strikeLo: null, strikeHi: 70, yesBid: 4000, yesAsk: 4200, probability: 0.41 }],
  distribution: [{ lo: null, hi: 70, p: 0.41 }, { lo: 70, hi: null, p: 0.59 }],
});

const settled = (eventTicker: string, result: string, value: string, closeTs: number | null = null, suffix = 'A'): Market => ({ ticker: `${eventTicker}-${suffix}`, eventTicker, result, expirationValue: value, closeTs }) as Market;

function fakeStore(rows: string[], truncated = false) {
  const calls: unknown[][] = [];
  return {
    calls,
    store: {
      snapshotsForSeries: async (...a: [string, number]) => {
        calls.push(a);
        return { rows: rows.map((payload) => ({ payload })), truncated };
      },
    },
  };
}

function fakeClient(markets: Market[], opts: { fail?: boolean; pages?: Market[][]; onPage?: (n: number) => void; historical?: Market[] } = {}) {
  const asked: MarketQuery[] = [];
  const askedHistorical: MarketQuery[] = [];
  const priorities: (Priority | undefined)[] = [];
  const client: OutcomesClient = {
    markets: async function* (q, priority) {
      asked.push(q);
      priorities.push(priority);
      if (opts.fail) throw new Error('the request failed');
      let n = 0;
      for (const page of opts.pages ?? [markets]) {
        n += 1;
        opts.onPage?.(n);
        yield Object.assign([...page], { skipped: 0 }) as CountedList<Market>;
      }
    },
    // The historical tier answers with the markets it holds among the tickers asked for.
    historicalMarkets: async function* (q) {
      askedHistorical.push(q);
      yield Object.assign((opts.historical ?? []).filter((m) => q.tickers?.includes(m.ticker)), { skipped: 0 }) as CountedList<Market>;
    },
  };
  return { client, asked, askedHistorical, priorities };
}

const read = (store: ReturnType<typeof fakeStore>['store'], client: OutcomesClient, signal = new AbortController().signal) =>
  createTrackRecordReader({ store, client, now: () => NOW }).read('KXS', signal);

describe('the track record reader', () => {
  it("asks the store for the series' snapshots up to the limit, and returns them in the store's order with the outcomes of the events that closed", async () => {
    const a = fakeStore([JSON.stringify(snap('E2', 1_900_000, 60)), JSON.stringify(snap('E2', 1_900_000, 3600)), JSON.stringify(snap('E1', 1_800_000, 60))]);
    const c = fakeClient([settled('E2', 'yes', '71'), settled('E1', 'no', '65')]);
    const out = await read(a.store, c.client);
    expect(a.calls).toEqual([['KXS', MAX_TRACK_SNAPSHOTS]]);
    expect(out.snapshots.map((s) => [s.eventTicker, s.horizonSec])).toEqual([['E2', 60], ['E2', 3600], ['E1', 60]]);
    expect(out.truncated).toBe(false);
    expect(out.outcomesRead).toBe('read');
    expect(out.outcomes.map((o) => [o.eventTicker, o.settledValue])).toEqual([['E2', 71], ['E1', 65]]); // the order the events were asked in
  });

  it('passes on that the store held more than it sent', async () => {
    const a = fakeStore([JSON.stringify(snap('E1', 1_800_000, 60))], true);
    expect((await read(a.store, fakeClient([]).client)).truncated).toBe(true);
  });

  it('leaves out a payload that is not JSON or not a snapshot, and keeps the rest', async () => {
    const a = fakeStore(['{ not json', JSON.stringify({ v: 2 }), JSON.stringify(snap('E1', 1_800_000, 60)), 'null']);
    const out = await read(a.store, fakeClient([]).client);
    expect(out.snapshots.map((s) => s.eventTicker)).toEqual(['E1']);
    expect(out.skipped).toBe(3); // counted, not silent
  });

  it('logs the skipped rows once per read, and not at all when there are none', async () => {
    const lines: string[] = [];
    const run = (rows: string[]) => createTrackRecordReader({ store: fakeStore(rows).store, client: fakeClient([]).client, now: () => NOW, log: (l) => lines.push(l) }).read('KXS', new AbortController().signal);
    expect((await run([JSON.stringify(snap('E1', 1_800_000, 60))])).skipped).toBe(0);
    expect(lines).toEqual([]);
    expect((await run(['{ not json', 'null', JSON.stringify(snap('E1', 1_800_000, 60))])).skipped).toBe(2);
    expect(lines).toHaveLength(1);
  });

  it('asks only about events whose close has passed, once each, and makes no request when there are none', async () => {
    const future = fakeStore([JSON.stringify(snap('E-FUTURE', NOW + 60, 30)), JSON.stringify(snap('E-FUTURE', NOW + 60, 10))]);
    const none = fakeClient([settled('E-FUTURE', 'yes', '1')]);
    const out = await read(future.store, none.client);
    expect(out).toMatchObject({ outcomes: [], outcomesRead: 'read' });
    expect(out.snapshots).toHaveLength(2);
    expect(none.asked).toEqual([]);

    const mixed = fakeStore([JSON.stringify(snap('E-FUTURE', NOW + 60, 30)), JSON.stringify(snap('E-PAST', NOW - 7200, 60)), JSON.stringify(snap('E-PAST', NOW - 7200, 3600))]);
    const c = fakeClient([settled('E-FUTURE', 'yes', '1'), settled('E-PAST', 'no', '2')]);
    expect((await read(mixed.store, c.client)).outcomes.map((o) => o.eventTicker)).toEqual(['E-PAST']);
  });

  it('asks about an event only once SETTLE_MARGIN_SEC has passed since its close, counted from the latest close its snapshots give', async () => {
    expect(SETTLE_MARGIN_SEC).toBe(3600);
    const c = fakeClient([settled('E-EXACT', 'yes', '1'), settled('E-SOON', 'yes', '2'), settled('E-MOVED', 'yes', '3')]);
    const a = fakeStore([
      JSON.stringify(snap('E-EXACT', NOW - SETTLE_MARGIN_SEC, 60)), // an hour to the second: asked
      JSON.stringify(snap('E-SOON', NOW - SETTLE_MARGIN_SEC + 1, 60)), // one second short: not asked
      JSON.stringify(snap('E-MOVED', NOW - 7200, 60)), // closed long ago at the first snapshot...
      JSON.stringify(snap('E-MOVED', NOW - 60, 3600)), // ...but Kalshi has since moved the close to a minute ago: not asked
    ]);
    const out = await read(a.store, c.client);
    expect(out.outcomes.map((o) => o.eventTicker)).toEqual(['E-EXACT']);
  });

  it("reads at the owner's priority", async () => {
    const a = fakeStore([JSON.stringify(snap('E1', 1_800_000, 60))]);
    const c = fakeClient([settled('E1', 'yes', '3')]);
    await read(a.store, c.client);
    expect(c.priorities).toEqual([Priority.Interactive]);
  });

  it('passes its signal on: an aborted request makes no read of Kalshi, and one aborted during the read stops it', async () => {
    const a = fakeStore([JSON.stringify(snap('E1', 1_800_000, 60))]);
    const gone = new AbortController();
    gone.abort();
    const c1 = fakeClient([settled('E1', 'yes', '3')]);
    const out = await read(a.store, c1.client, gone.signal);
    expect(c1.asked).toEqual([]);
    expect(out).toMatchObject({ outcomes: [], outcomesRead: 'failed' }); // the channel ignores the answer of a request that has gone
    expect(out.snapshots).toHaveLength(1);

    const mid = new AbortController();
    const filler = (i: number): Market[] => [settled(`E-OTHER-${i}`, 'yes', '1', NOW)];
    const c2 = fakeClient([], { pages: [filler(1), filler(2), filler(3)], onPage: (n) => n === 2 && mid.abort() });
    let pulled = 0;
    const markets = c2.client.markets;
    const counting: OutcomesClient = { ...c2.client, markets: async function* (q, p) { for await (const page of markets(q, p)) { pulled += 1; yield page; } } };
    expect((await read(a.store, counting, mid.signal)).outcomesRead).toBe('failed');
    expect(pulled).toBe(2);
  });

  it('says the outcomes were read in part when the read stopped at its page cap with an event still missing', async () => {
    const a = fakeStore([JSON.stringify(snap('E-MISSING', 1_800_000, 60))]);
    const pages = Array.from({ length: MAX_OUTCOME_PAGES + 2 }, (_, i): Market[] => [settled(`E-OTHER-${i}`, 'yes', '1', 1_900_000)]);
    const out = await read(a.store, fakeClient([], { pages }).client);
    expect(out).toMatchObject({ outcomes: [], outcomesRead: 'partial' });
    expect(out.snapshots).toHaveLength(1);
  });

  it("starts the live read at the earliest horizon time of the event, not its recorded close, so a market that closed early is still in it", async () => {
    // Snapshot close 1_800_000, taken 3600 s before: the event's markets can't have closed before 1_796_400, and none settled before that.
    const a = fakeStore([JSON.stringify(snap('E1', 1_800_000, 3600))]);
    const c = fakeClient([settled('E1', 'no', '70')]);
    await read(a.store, c.client);
    expect(c.asked).toEqual([{ seriesTicker: 'KXS', status: 'settled', minSettledTs: 1_796_400, limit: 1000 }]);
  });

  it('bounds an event by its observed snapshots, and by all its rows when none was observed, and still asks about it', async () => {
    const notObserved = (eventTicker: string, closeTs: number, horizonSec: number): TrackSnapshot => ({ ...snap(eventTicker, closeTs, horizonSec), observed: false, notObservedReason: 'closed', requestedAtMs: null, proof: null, method: null, markets: [], distribution: null });
    // E1: an observed row at horizon 600 (bound 1_799_400) and a not-observed row at 7200 (1_792_800): only the observed one counts.
    const solo = fakeStore([JSON.stringify(snap('E1', 1_800_000, 600)), JSON.stringify(notObserved('E1', 1_800_000, 7200))]);
    const c1 = fakeClient([settled('E1', 'no', '70')]);
    await read(solo.store, c1.client);
    expect(c1.asked[0]!.minSettledTs).toBe(1_799_400);

    // E2: only a not-observed row, at horizon 3600 (bound 1_696_400): asked about all the same, and the bound comes from that row. It
    // has no recorded tickers, so it is found only if the live tier has it.
    const a = fakeStore([JSON.stringify(notObserved('E2', 1_700_000, 3600))]);
    const c2 = fakeClient([settled('E2', 'yes', '5')]);
    const out = await read(a.store, c2.client);
    expect(c2.asked[0]!.minSettledTs).toBe(1_696_400);
    expect(out.outcomes.map((o) => o.eventTicker)).toEqual(['E2']);
    expect(c2.askedHistorical).toEqual([]);
  });

  it('bounds an event with no observed row by the earliest horizon time of all its rows, whichever order the store gives them in', async () => {
    const notObserved = (closeTs: number, horizonSec: number): string =>
      JSON.stringify({ ...snap('E1', closeTs, horizonSec), observed: false, notObservedReason: 'closed', requestedAtMs: null, proof: null, method: null, markets: [], distribution: null });
    // Horizons 3600 (bound 1_696_400) and 7200 (bound 1_692_800): the earlier bound wins, first or last in the store's order.
    for (const rows of [[notObserved(1_700_000, 3600), notObserved(1_700_000, 7200)], [notObserved(1_700_000, 7200), notObserved(1_700_000, 3600)]]) {
      const a = fakeStore(rows);
      const c = fakeClient([settled('E1', 'no', '70')]);
      const out = await read(a.store, c.client);
      expect(c.asked[0]!.minSettledTs).toBe(1_692_800);
      expect(out.outcomes.map((o) => o.eventTicker)).toEqual(['E1']);
    }
  });

  it('bounds an event by the earliest horizon time of its observed rows, whichever order the store gives them in, a not-observed row ignored', async () => {
    const notObserved = JSON.stringify({ ...snap('E1', 1_800_000, 9000), observed: false, notObservedReason: 'closed', requestedAtMs: null, proof: null, method: null, markets: [], distribution: null });
    const shortH = JSON.stringify(snap('E1', 1_800_000, 600)); // bound 1_799_400
    const longH = JSON.stringify(snap('E1', 1_800_000, 7200)); // bound 1_792_800: the earlier one, the bound
    // The not-observed row (horizon 9000, bound 1_791_000) is earlier still and never counts. The last order starts with it, so the
    // observed bound has to be taken from the rows after the first.
    for (const rows of [[shortH, longH], [longH, shortH], [notObserved, shortH, longH], [notObserved, longH, shortH]]) {
      const a = fakeStore(rows);
      const c = fakeClient([settled('E1', 'no', '70')]);
      await read(a.store, c.client);
      expect(c.asked[0]!.minSettledTs).toBe(1_792_800);
    }
  });

  it('starts the live read at the earliest bound among the events asked about', async () => {
    const a = fakeStore([JSON.stringify(snap('E1', 1_800_000, 60)), JSON.stringify(snap('E2', 1_700_000, 60))]);
    const c = fakeClient([settled('E1', 'yes', '1'), settled('E2', 'no', '2'), settled('E3', 'no', '3')]);
    const out = await read(a.store, c.client);
    expect(out.outcomes.map((o) => o.eventTicker)).toEqual(['E1', 'E2']);
    expect(c.asked).toEqual([{ seriesTicker: 'KXS', status: 'settled', minSettledTs: 1_699_940, limit: 1000 }]);
  });

  it("asks the historical tier for an event's market tickers, the union over its snapshots, when the live tier did not return them", async () => {
    // The market list can change between an event's snapshots: A went out of the listing, B came in.
    const moved = (horizonSec: number, ticker: string): TrackSnapshot => ({ ...snap('E1', 1_800_000, horizonSec), markets: [{ ...snap('E1', 1_800_000, horizonSec).markets[0]!, ticker }] });
    const a = fakeStore([JSON.stringify(moved(60, 'E1-B')), JSON.stringify(moved(3600, 'E1-A')), JSON.stringify(moved(7200, 'E1-A'))]);
    const c = fakeClient([], { historical: [settled('E1', 'no', '70', null, 'A'), settled('E1', 'yes', '70', null, 'B')] });
    const out = await read(a.store, c.client);
    expect(c.askedHistorical).toEqual([{ tickers: ['E1-B', 'E1-A'], limit: 1000 }]);
    expect(out.outcomes).toEqual([{ eventTicker: 'E1', settledValue: 70, markets: [{ ticker: 'E1-A', result: 'no' }, { ticker: 'E1-B', result: 'yes' }] }]);
    expect(out.outcomesRead).toBe('read');
  });

  it('returns the snapshots with outcomesRead failed when the outcomes cannot be read', async () => {
    const a = fakeStore([JSON.stringify(snap('E1', 1_800_000, 60))]);
    const out = await read(a.store, fakeClient([], { fail: true }).client);
    expect(out.snapshots).toHaveLength(1);
    expect(out).toMatchObject({ outcomes: [], outcomesRead: 'failed' });
  });

  it('fails when the store fails: with no snapshots there is nothing to answer', async () => {
    const reader = createTrackRecordReader({ store: { snapshotsForSeries: () => Promise.reject(new Error('storage is unavailable')) }, client: fakeClient([]).client, now: () => NOW });
    await expect(reader.read('KXS', new AbortController().signal)).rejects.toThrow('storage is unavailable');
  });

  it('takes a store that answers at once as well as one that answers later', async () => {
    const rows = [{ payload: JSON.stringify(snap('E1', 1_800_000, 60)) }];
    const reader = createTrackRecordReader({ store: { snapshotsForSeries: () => ({ rows, truncated: false }) }, client: fakeClient([settled('E1', 'yes', '3')]).client, now: () => NOW });
    expect((await reader.read('KXS', new AbortController().signal)).outcomes).toHaveLength(1);
  });
});
