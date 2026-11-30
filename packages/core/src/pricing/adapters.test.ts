import { describe, expect, it } from 'vitest';
import { NOW } from './pricing-test-support';
import { KalshiHttpError } from '../kalshi/client';
import { market, series, syntheticEvent, syntheticMarket } from '../kalshi/fixtures';
import { parseEventWithMarkets } from '../kalshi/parse';
import type { CountedList, Market } from '../kalshi/types';
import type { LiveMarketInfo } from '../live/hub';
import { feeInputsFrom, mergeLiveInfo, noteEventRead, proofInputFrom, type FreshReadSink } from './adapters';
import { proveCoverage } from './coverage';
import { resolveFee, type LiveFeeUpdate } from './fees';
import { payoutTest } from './payout';
import { readEventView, readPastResults, type PricingClient, type ReadDeps } from './reads';
import { parseResolutions } from './resolutions';
import type { PayoutResult } from './types';

// SYNTHETIC data only. The tests run the chain the event view runs: a fake client, the opening reads, the
// hub's live values, the $1 test, the fee and the coverage proof.

const SERIES = 'KXSYNBR';
const EVENT = `${SERIES}-26JAN01`;

const list = <T>(items: T[], skipped = 0): CountedList<T> => Object.assign(items, { skipped });
const resolutions = parseResolutions({ version: 1, entries: [{ series: SERIES, resolution: '1', source: 'invented for a test', checked: '2026-11-11' }] });

/** E1 of the grid examples, on whole units: it is proven when everything is read. */
const SPECS: [string, Record<string, unknown>][] = [
  ['A', { strike_type: 'less', floor_strike: null, cap_strike: 71 }],
  ['B', { strike_type: 'between', floor_strike: 71, cap_strike: 72 }],
  ['C', { strike_type: 'between', floor_strike: 73, cap_strike: 74 }],
  ['D', { strike_type: 'between', floor_strike: 75, cap_strike: 76 }],
  ['E', { strike_type: 'greater', floor_strike: 76, cap_strike: null }],
];
const tickers = SPECS.map(([k]) => `${EVENT}-${k}`);
const PASSES: PayoutResult = { kind: 'pays-one-dollar' };

function eventRaw(over: Record<string, Record<string, unknown>> = {}) {
  const markets = SPECS.map(([k, strikes]) =>
    syntheticMarket({ ticker: `${EVENT}-${k}`, event_ticker: EVENT, settlement_bounds_type: 'default', ...strikes, ...over[k] }),
  );
  return { event: { ...syntheticEvent({ event_ticker: EVENT, series_ticker: SERIES }), markets } };
}

function settledEvents(n: number): Market[] {
  const out: Market[] = [];
  for (let e = 0; e < n; e++) {
    out.push(market({ ticker: `${SERIES}-P${e}-M`, event_ticker: `${SERIES}-P${e}`, status: 'finalized', result: 'yes', expiration_value: '72' }));
  }
  return out;
}

interface World {
  /** The reads that fail, by the client method's name. */
  fail?: Partial<Record<keyof PricingClient, true>>;
  /** Changes to a market's raw fields, by its letter. */
  over?: Record<string, Record<string, unknown>>;
  /** How many events the live tier of the past results holds. */
  liveEvents?: number;
}

const busy = (what: string): never => {
  throw new KalshiHttpError(503, `/${what}`, 'busy');
};

/** A fake client for one event of five markets, a series on whole units, and settled events on 72. */
function client({ fail = {}, over, liveEvents = 12 }: World = {}): PricingClient {
  const one = <T>(name: keyof PricingClient, page: CountedList<T>): AsyncIterable<CountedList<T>> => ({
    async *[Symbol.asyncIterator]() {
      if (fail[name]) busy(name);
      yield page;
    },
  });
  return {
    eventWithMarkets: async () => (fail.eventWithMarkets ? busy('event') : parseEventWithMarkets(eventRaw(over))),
    series: async () => (fail.series ? busy('series') : series({ ticker: SERIES })),
    seriesFeeChanges: async () => (fail.seriesFeeChanges ? busy('series fee changes') : list([])),
    eventFeeChanges: () => one('eventFeeChanges', list([])),
    markets: () => one('markets', list(settledEvents(liveEvents))),
    historicalMarkets: () => one('historicalMarkets', list([])),
  };
}

const deps = (world: World = {}, nowMs = NOW * 1000): ReadDeps => ({ client: client(world), now: () => NOW, nowMs: () => nowMs });

const noInfo = (): LiveMarketInfo => ({
  openTs: null,
  closeTs: null,
  priceLevelStructure: null,
  priceRanges: null,
  strikes: { strikeType: null, floorStrike: null, capStrike: null, customStrike: null },
  unreadable: [],
});

/** What an event view does with the reads, the hub's values and the core. */
async function run(world: World = {}, hub: Record<string, LiveMarketInfo> = {}, updates: LiveFeeUpdate[] = []) {
  const d = deps(world);
  const view = await readEventView(d, EVENT);
  const past = await readPastResults(d, SERIES);
  const info = new Map(Object.entries(hub));
  const payouts = new Map<string, PayoutResult>();
  if (view.event.kind === 'read') {
    for (const m of view.event.value.markets) {
      const i = info.get(m.ticker);
      payouts.set(m.ticker, payoutTest(mergeLiveInfo(m, i), i?.unreadable ?? []).result);
    }
  }
  const feeInput = feeInputsFrom(view, updates, NOW);
  const proofInput = proofInputFrom(view, info, payouts, resolutions, past.value, [], false, NOW);
  return { view, payouts, feeInput, fee: resolveFee(feeInput), proofInput, proof: proveCoverage(proofInput) };
}

describe('the chain from the reads to the fee and the proof', () => {
  it('proves the event and finds the fee when everything is read', async () => {
    const r = await run();
    expect(r.fee).toMatchObject({ kind: 'value', value: { source: 'series' } });
    expect(r.proof).toMatchObject({ kind: 'proven', readAt: NOW });
    expect(r.proof.kind === 'proven' && [...r.proof.checked].sort()).toEqual([...tickers].sort());
  });

  it('never reads a failed fee-change list as no changes: the fee is unknown', async () => {
    for (const name of ['seriesFeeChanges', 'eventFeeChanges'] as const) {
      const r = await run({ fail: { [name]: true } });
      expect(r.feeInput[name]).toBeNull();
      expect(r.fee).toMatchObject({ kind: 'withheld', reason: 'fee-unknown', problem: 'fee-changes-unread' });
    }
  });

  it('never reads a failed series read as a series without a fee: the series is unknown, and the proof has none', async () => {
    const r = await run({ fail: { series: true } });
    expect(r.feeInput.series).toBeNull();
    expect(r.fee).toMatchObject({ kind: 'withheld', reason: 'series-unknown' });
    expect(r.proofInput.series).toBeNull();
    expect(r.proof).toMatchObject({ kind: 'not-proven', reason: 'event-or-series-unknown' });
  });

  it('never reads a failed event read as an event with no markets: there is no event, and no fresh read', async () => {
    const r = await run({ fail: { eventWithMarkets: true } });
    expect(r.feeInput.event).toBeNull();
    expect(r.fee).toMatchObject({ kind: 'withheld', reason: 'event-unknown' });
    expect(r.proofInput.eventRead).toBeNull();
    expect(r.proof).toEqual({ kind: 'not-proven', reason: 'no-fresh-event-read' });
  });

  it('never reads failed past results as empty ones, whichever tier failed', async () => {
    // A live tier that fails; and a historical tier that fails after a live tier of 3 events (fewer than 10, so it is asked).
    for (const world of [{ fail: { markets: true } as const }, { fail: { historicalMarkets: true } as const, liveEvents: 3 }]) {
      const past = (await readPastResults(deps(world), SERIES)).value;
      const view = await readEventView(deps(), EVENT);
      const input = proofInputFrom(view, new Map(), new Map(tickers.map((t) => [t, PASSES])), resolutions, past, [], false, NOW);
      expect(proveCoverage(input)).toMatchObject({ kind: 'not-proven', reason: 'past-results' });
    }
  });

  it('carries the hub\'s unreadable marks, so a field the hub could not read leaves the market unknown whatever the row says', async () => {
    const marked = { ...noInfo(), unreadable: ['floor_strike'] };
    const r = await run({}, { [`${EVENT}-B`]: marked });
    expect(r.payouts.get(`${EVENT}-B`)).toEqual({ kind: 'unknown', fields: ['floor_strike'] });
    expect(r.proofInput.eventRead?.value.markets.find((m) => m.ticker === `${EVENT}-B`)?.unreadable).toEqual(['floor_strike']);
    expect(r.proof).toMatchObject({ kind: 'not-proven', tickers: [`${EVENT}-B`] });
  });

  it('keeps a strike the row kept as text unreadable: the market has no numeric bounds, never a missing bound', async () => {
    const r = await run({ over: { E: { floor_strike: 'about 76' } } });
    expect(r.proof).toMatchObject({ kind: 'not-proven', reason: 'no-numeric-bounds', tickers: [`${EVENT}-E`] });
  });

  it('puts the hub\'s live strikes over the row, and leaves the row\'s where the hub has none', async () => {
    // C's floor moves to 73.5 while improvedbroccoli was watching: the proof must see it, not the row's 73.
    const live = { ...noInfo(), strikes: { strikeType: null, floorStrike: '73.5', capStrike: null, customStrike: null } };
    const r = await run({}, { [`${EVENT}-C`]: live });
    const market = (k: string) => r.proofInput.eventRead?.value.markets.find((x) => x.ticker === `${EVENT}-${k}`);
    expect(market('C')).toMatchObject({ strikeType: 'between', floorStrike: '73.5', capStrike: '74', unreadable: [] });
    expect(market('B')).toMatchObject({ floorStrike: '71', capStrike: '72', unreadable: [] }); // no hub value: the row's
    expect(r.proof).toMatchObject({ kind: 'not-proven', reason: 'grid' });
  });

  it('takes isProvisional from the event read', async () => {
    const r = await run({ over: { D: { is_provisional: true } } });
    expect(r.proofInput.eventRead?.value.markets.map((m) => m.isProvisional)).toEqual([false, false, false, true, false]);
    expect(r.proof).toMatchObject({ kind: 'not-proven', reason: 'provisional', tickers: [`${EVENT}-D`] });
  });

  it('passes the live fee updates and the time on to the fee', async () => {
    const update: LiveFeeUpdate = { eventTicker: EVENT, feeTypeOverride: 'quadratic', feeMultiplierOverride: '0.5', receivedAt: NOW - 1 };
    const r = await run({}, {}, [update]);
    expect(r.feeInput).toMatchObject({ now: NOW, updates: [update] });
    expect(r.fee).toMatchObject({ kind: 'value', value: { source: 'event' } });
  });
});

describe('telling the hub about a fresh read', () => {
  function sink() {
    const calls: [string, readonly string[], number][] = [];
    const times: [string, { openTs: number | null; closeTs: number | null } | undefined][] = [];
    const hub: FreshReadSink = { noteFreshRead: (t, readable, ms, tm) => void (calls.push([t, [...readable], ms]), times.push([t, tm])) };
    return { hub, calls, times };
  }

  it('gives each market\'s readable fields and the request time of the read', async () => {
    const view = await readEventView(deps({ over: { C: { cap_strike: { x: 1 } } } }, 1_800_000_123_456), EVENT);
    const s = sink();
    expect(noteEventRead(s.hub, view.event)).toEqual(tickers);
    expect(s.calls).toHaveLength(5);
    expect(s.calls.every(([, , ms]) => ms === 1_800_000_123_456)).toBe(true);
    const fieldsOf = (k: string) => s.calls.find(([t]) => t === `${EVENT}-${k}`)![1];
    expect(fieldsOf('B')).toContain('cap_strike');
    expect(fieldsOf('C')).toContain('floor_strike');
    expect(fieldsOf('C')).not.toContain('cap_strike'); // kept as text: a mark on it must stay
  });

  it("gives each market's own open and close times, for the hub to hold in place of a message's it drops", async () => {
    const view = await readEventView(deps({}), EVENT);
    const s = sink();
    noteEventRead(s.hub, view.event);
    expect(view.event.kind === 'read' && view.event.value.markets.length).toBe(5);
    if (view.event.kind !== 'read') return;
    for (const m of view.event.value.markets) expect(s.times.find(([t]) => t === m.ticker)![1]).toEqual({ openTs: m.openTs, closeTs: m.closeTs });
  });

  it('tells it nothing when the read failed', async () => {
    const view = await readEventView(deps({ fail: { eventWithMarkets: true } }), EVENT);
    const s = sink();
    expect(noteEventRead(s.hub, view.event)).toEqual([]);
    expect(s.calls).toEqual([]);
  });
});
