import { describe, expect, it } from 'vitest';
import { KalshiHttpError, KalshiPublicClient, type MarketQuery } from '../kalshi/client';
import { syntheticEvent, syntheticEventFeeChange, syntheticMarket, syntheticSeries, syntheticSeriesFeeChange } from '../kalshi/fixtures';
import { parseEventFeeChange, parseEventWithMarkets, parseMarket, parseSeries, parseSeriesFeeChange } from '../kalshi/parse';
import { Priority } from '../kalshi/rate-limiter';
import type { CountedList, EventFeeChange, Market } from '../kalshi/types';
import { parseExactDecimal } from '../kalshi/decimal';
import { checkPastResults } from './coverage';
import {
  PAST_RESULTS_LIMIT,
  readEvent,
  readEventFeeChanges,
  readEventView,
  readPastResults,
  readSeries,
  readSeriesFeeChanges,
  type PastTier,
  type PricingClient,
  type ReadDeps,
  type SettledMarket,
} from './reads';

// SYNTHETIC data only: tickers and values are invented.

const T0 = 1_800_000_000;

function list<T>(items: T[], skipped = 0): CountedList<T> {
  return Object.assign(items, { skipped });
}

/** A clock the fakes move on, so a test can tell when a reply "arrived". */
function clock() {
  let t = T0;
  return { now: () => t, advance: (s: number) => (t += s) };
}

/** A client whose methods all fail the test unless given. */
function fake(methods: Partial<PricingClient>): PricingClient {
  const unexpected = (name: string) => () => {
    throw new Error(`unexpected call: ${name}`);
  };
  return {
    eventWithMarkets: unexpected('eventWithMarkets'),
    series: unexpected('series'),
    seriesFeeChanges: unexpected('seriesFeeChanges'),
    eventFeeChanges: unexpected('eventFeeChanges'),
    markets: unexpected('markets'),
    historicalMarkets: unexpected('historicalMarkets'),
    ...methods,
  };
}

/**
 * Pages played back one at a time; `requested` counts the pages asked for, so a test can see that paging stopped. Each page
 * "arrives" `step` seconds after it is asked for.
 */
function pages<T>(c: ReturnType<typeof clock>, items: (CountedList<T> | Error)[], step = 1) {
  const log = { requested: 0 };
  const gen = async function* () {
    for (const p of items) {
      log.requested += 1;
      c.advance(step);
      if (p instanceof Error) throw p;
      yield p;
    }
  };
  return { gen, log };
}

/** A settled market of `event`, read through the real parser. */
function settled(event: string, n: number, overrides: Record<string, unknown> = {}): Market {
  return parseMarket(
    syntheticMarket({ ticker: `${event}-M${n}`, event_ticker: event, status: 'finalized', result: 'yes', expiration_value: '71', ...overrides }),
  );
}

/** `events` events of `perEvent` settled markets each, named `KXSYNPAST-E<i>`. */
function settledEvents(events: number, perEvent = 1, from = 0): Market[] {
  const out: Market[] = [];
  for (let e = from; e < from + events; e++) for (let n = 0; n < perEvent; n++) out.push(settled(`KXSYNPAST-E${e}`, n));
  return out;
}

describe('the event read', () => {
  const read = parseEventWithMarkets({
    event: {
      ...syntheticEvent(),
      markets: [syntheticMarket({ ticker: 'KXTEST-A' }), syntheticMarket({ ticker: 'KXTEST-B', is_provisional: true }), { ticker: 'KXTEST-BAD' }],
    },
  });

  it('returns what it read, dated when the reply arrived, with the skipped count and each market\'s is_provisional', async () => {
    const c = clock();
    const asked: unknown[] = [];
    const client = fake({
      eventWithMarkets: async (ticker, priority) => {
        asked.push([ticker, priority]);
        c.advance(3); // the reply takes 3 seconds
        return read;
      },
    });
    const r = await readEvent({ client, now: c.now }, 'KXTEST-26JAN01');
    expect(r).toMatchObject({ kind: 'read', readAt: T0 + 3 });
    if (r.kind !== 'read') throw new Error('unreachable');
    expect(r.value.skipped).toBe(1);
    expect(r.value.markets.map((m) => [m.ticker, m.isProvisional])).toEqual([
      ['KXTEST-A', false],
      ['KXTEST-B', true],
    ]);
    expect(asked).toEqual([['KXTEST-26JAN01', Priority.Interactive]]);
  });

  it('returns a failure, never throws, and keeps Kalshi\'s status when it answered', async () => {
    const c = clock();
    const failing = (err: Error): ReadDeps => ({
      client: fake({
        eventWithMarkets: async () => {
          c.advance(2);
          throw err;
        },
      }),
      now: c.now,
    });
    expect(await readEvent(failing(new KalshiHttpError(404, '/events/X', 'not found')), 'X')).toEqual({ kind: 'failed', status: 404, failedAt: T0 + 2 });
    expect(await readEvent(failing(new KalshiHttpError(503, '/events/X', 'busy')), 'X')).toMatchObject({ kind: 'failed', status: 503 });
    // No usable answer: a network failure, a reply that wasn't JSON (the client says 200), a reply without its markets list.
    expect(await readEvent(failing(new Error('socket hang up')), 'X')).toMatchObject({ kind: 'failed', status: null });
    expect(await readEvent(failing(new KalshiHttpError(200, '/events/X', 'response was not JSON')), 'X')).toMatchObject({ kind: 'failed', status: null });
    expect(await readEvent(failing(new TypeError('event: missing "markets" list')), 'X')).toMatchObject({ kind: 'failed', status: null });
  });
});

describe('the request time', () => {
  /** A millisecond clock apart from the seconds one: it moves only when a test moves it, and logs when it is read. */
  function msClock(start = 1_800_000_000_000) {
    let t = start;
    const reads: number[] = [];
    return { nowMs: () => (reads.push(t), t), advance: (ms: number) => (t += ms), reads };
  }

  it('records the millisecond clock just before the first request, not when the reply comes', async () => {
    const c = clock();
    const ms = msClock();
    const client = fake({
      eventWithMarkets: async () => {
        ms.advance(3_000); // the reply takes 3 s
        c.advance(3);
        return parseEventWithMarkets({ event: { ...syntheticEvent(), markets: [syntheticMarket()] } });
      },
    });
    const r = await readEvent({ client, now: c.now, nowMs: ms.nowMs }, 'KXTEST-26JAN01');
    expect(r).toMatchObject({ kind: 'read', requestedAtMs: 1_800_000_000_000, readAt: T0 + 3 });
  });

  it('takes it once for a read of several pages, before the first one', async () => {
    const c = clock();
    const ms = msClock();
    const p = pages<EventFeeChange>(c, [list([parseEventFeeChange(syntheticEventFeeChange())]), list([])]);
    const client = fake({
      eventFeeChanges: () => {
        ms.advance(10);
        return p.gen();
      },
    });
    const start = ms.nowMs();
    ms.reads.length = 0;
    const r = await readEventFeeChanges({ client, now: c.now, nowMs: ms.nowMs }, 'KXTEST-26JAN01');
    expect(ms.reads).toHaveLength(1);
    expect(r).toMatchObject({ kind: 'read', requestedAtMs: start });
  });

  it('is on the event read an event view returns, and defaults to Date.now', async () => {
    const before = Date.now();
    const client = fake({
      eventWithMarkets: async () => parseEventWithMarkets({ event: { ...syntheticEvent(), markets: [syntheticMarket()] } }),
      series: async () => parseSeries(syntheticSeries()),
      seriesFeeChanges: async () => list([]),
      eventFeeChanges: () => ({ async *[Symbol.asyncIterator]() { yield list<EventFeeChange>([]); } }),
    });
    const view = await readEventView({ client, now: () => T0 }, 'KXTEST-26JAN01');
    const after = Date.now();
    if (view.event.kind !== 'read') throw new Error('unreachable');
    expect(view.event.requestedAtMs).toBeGreaterThanOrEqual(before);
    expect(view.event.requestedAtMs).toBeLessThanOrEqual(after);
  });
});

describe('the series read', () => {
  it('returns the series, dated when it arrived, or a failure', async () => {
    const c = clock();
    const series = parseSeries(syntheticSeries());
    const ok = fake({
      series: async (ticker) => {
        c.advance(1);
        expect(ticker).toBe('KXTEST');
        return series;
      },
    });
    expect(await readSeries({ client: ok, now: c.now }, 'KXTEST')).toMatchObject({ kind: 'read', value: series, readAt: T0 + 1 });
    const bad = fake({
      series: async () => {
        throw new KalshiHttpError(429, '/series/KXTEST', 'slow down');
      },
    });
    expect(await readSeries({ client: bad, now: c.now }, 'KXTEST')).toEqual({ kind: 'failed', status: 429, failedAt: T0 + 1 });
  });
});

describe('the fee-change reads', () => {
  it('asks for the series\' past and upcoming changes, and returns them with the count it skipped', async () => {
    const c = clock();
    const asked: unknown[] = [];
    const client = fake({
      seriesFeeChanges: async (q) => {
        asked.push(q);
        c.advance(1);
        return list([parseSeriesFeeChange(syntheticSeriesFeeChange())], 1);
      },
    });
    const r = await readSeriesFeeChanges({ client, now: c.now }, 'KXTEST');
    expect(asked).toEqual([{ seriesTicker: 'KXTEST', showHistorical: true }]);
    expect(r).toMatchObject({ kind: 'read', readAt: T0 + 1 });
    if (r.kind !== 'read') throw new Error('unreachable');
    expect(r.value.map((ch) => ch.id)).toEqual(['fc-series-1']);
    expect(r.value.skipped).toBe(1); // the core reads this as "fee unknown"
  });

  it('tells an empty list from a failed read', async () => {
    const c = clock();
    const empty = fake({ seriesFeeChanges: async () => list([]) });
    const r = await readSeriesFeeChanges({ client: empty, now: c.now }, 'KXTEST');
    expect(r.kind).toBe('read');
    if (r.kind === 'read') expect([[...r.value], r.value.skipped]).toEqual([[], 0]);
    const failed = fake({
      seriesFeeChanges: async () => {
        throw new KalshiHttpError(500, '/series/fee_changes', 'oops');
      },
    });
    expect(await readSeriesFeeChanges({ client: failed, now: c.now }, 'KXTEST')).toMatchObject({ kind: 'failed', status: 500 });
  });

  it('reads every page of the event\'s changes, adds up what they skipped, and dates the list by its first page', async () => {
    const c = clock();
    const change = (id: string) => parseEventFeeChange(syntheticEventFeeChange({ id }));
    const p = pages<EventFeeChange>(c, [list([change('e1')], 1), list([change('e2'), change('e3')], 2)]);
    const asked: unknown[] = [];
    const client = fake({
      eventFeeChanges: (q) => {
        asked.push(q);
        return p.gen();
      },
    });
    const r = await readEventFeeChanges({ client, now: c.now }, 'KXTEST-26JAN01');
    expect(asked).toEqual([{ eventTicker: 'KXTEST-26JAN01' }]);
    expect(p.log.requested).toBe(2);
    expect(r).toMatchObject({ kind: 'read', readAt: T0 + 1 }); // the first page's time, not the last's (T0 + 2)
    if (r.kind !== 'read') throw new Error('unreachable');
    expect(r.value.map((ch) => ch.id)).toEqual(['e1', 'e2', 'e3']);
    expect(r.value.skipped).toBe(3);
  });

  it('fails the whole event read when a later page fails, rather than return a partial list', async () => {
    const c = clock();
    const p = pages<EventFeeChange>(c, [list([parseEventFeeChange(syntheticEventFeeChange())]), new KalshiHttpError(502, '/events/fee_changes', 'bad gateway')]);
    const r = await readEventFeeChanges({ client: fake({ eventFeeChanges: () => p.gen() }), now: c.now }, 'KXTEST-26JAN01');
    expect(r).toEqual({ kind: 'failed', status: 502, failedAt: T0 + 2 });
  });

  it('reads the event\'s changes again after a live event_fee_update, picking up a change scheduled since', async () => {
    const c = clock();
    const before = [parseEventFeeChange(syntheticEventFeeChange({ id: 'e1' }))];
    const after = [...before, parseEventFeeChange(syntheticEventFeeChange({ id: 'e2', scheduled_ts: '2027-01-15T00:00:00Z' }))];
    let replies = [before, after];
    const client = fake({
      eventFeeChanges: () =>
        (async function* () {
          c.advance(1);
          const [next, ...rest] = replies;
          replies = rest;
          yield list(next!);
        })(),
    });
    const first = await readEventFeeChanges({ client, now: c.now }, 'KXTEST-26JAN01');
    c.advance(600); // the update arrives ten minutes later
    const again = await readEventFeeChanges({ client, now: c.now }, 'KXTEST-26JAN01');
    expect(first).toMatchObject({ kind: 'read', readAt: T0 + 1 });
    expect(again).toMatchObject({ kind: 'read', readAt: T0 + 602 });
    if (again.kind !== 'read') throw new Error('unreachable');
    expect(again.value.map((ch) => [ch.id, ch.scheduledTs])).toEqual([
      ['e1', Date.UTC(2026, 1, 1) / 1000],
      ['e2', Date.UTC(2027, 0, 15) / 1000],
    ]);
  });
});

describe('the reads that open an event view', () => {
  const event = parseEventWithMarkets({ event: { ...syntheticEvent(), markets: [syntheticMarket()] } });

  /** A client that logs each call when it starts and when it finishes, each taking a second on the clock. */
  function logged(c: ReturnType<typeof clock>, log: string[], over: Partial<PricingClient> = {}): PricingClient {
    const call = async <T>(name: string, value: T): Promise<T> => {
      log.push(`start ${name}`);
      await new Promise((resolve) => setTimeout(resolve, 0)); // yields, so a call made in parallel would start before this ends
      c.advance(1);
      log.push(`end ${name}`);
      return value;
    };
    return fake({
      eventWithMarkets: () => call('event', event),
      series: () => call('series', parseSeries(syntheticSeries())),
      seriesFeeChanges: () => call('seriesFeeChanges', list([syntheticSeriesFeeChange()].map(parseSeriesFeeChange))),
      eventFeeChanges: () => ({
        async *[Symbol.asyncIterator]() {
          yield await call('eventFeeChanges', list([syntheticEventFeeChange()].map(parseEventFeeChange)));
        },
      }),
      ...over,
    });
  }

  it('reads the event, the series and then the two fee-change lists, each after the one before, so the lists are dated at or after the rows', async () => {
    const c = clock();
    const log: string[] = [];
    const r = await readEventView({ client: logged(c, log), now: c.now }, 'KXTEST-26JAN01');
    expect(log).toEqual([
      'start event', 'end event',
      'start series', 'end series',
      'start seriesFeeChanges', 'end seriesFeeChanges',
      'start eventFeeChanges', 'end eventFeeChanges',
    ]);
    if (r.event.kind !== 'read' || r.series?.kind !== 'read' || r.seriesFeeChanges?.kind !== 'read' || r.eventFeeChanges?.kind !== 'read') throw new Error('unreachable');
    expect(r.seriesFeeChanges.readAt).toBeGreaterThanOrEqual(r.series.readAt);
    expect(r.seriesFeeChanges.readAt).toBeGreaterThanOrEqual(r.event.readAt);
    expect(r.eventFeeChanges.readAt).toBeGreaterThanOrEqual(r.series.readAt);
    expect(r.eventFeeChanges.readAt).toBeGreaterThanOrEqual(r.event.readAt);
  });

  it('still reads both fee-change lists when the series read failed, and keeps the failure as it is', async () => {
    const c = clock();
    const log: string[] = [];
    const client = logged(c, log, {
      series: async () => {
        throw new KalshiHttpError(500, '/series/KXTEST', 'oops');
      },
    });
    const r = await readEventView({ client, now: c.now }, 'KXTEST-26JAN01');
    expect(r.event.kind).toBe('read');
    expect(r.series).toMatchObject({ kind: 'failed', status: 500 });
    // The lists need only the series ticker, which the event gave; the fee is unknown for want of the series row, not for want of them.
    expect(r.seriesFeeChanges?.kind).toBe('read');
    expect(r.eventFeeChanges?.kind).toBe('read');
    expect(log.filter((l) => l.startsWith('start'))).toEqual(['start event', 'start seriesFeeChanges', 'start eventFeeChanges']);
  });

  it('asks for the series of the event it read, and makes no other read when the event read failed', async () => {
    const c = clock();
    const asked: string[] = [];
    const ok = logged(c, [], {
      series: async (t) => {
        asked.push(t);
        return parseSeries(syntheticSeries());
      },
    });
    await readEventView({ client: ok, now: c.now }, 'KXTEST-26JAN01');
    expect(asked).toEqual([event.event.seriesTicker]);
    const log: string[] = [];
    const down = logged(c, log, {
      eventWithMarkets: async () => {
        throw new KalshiHttpError(404, '/events/X', 'no');
      },
    });
    expect(await readEventView({ client: down, now: c.now }, 'X')).toEqual({
      event: { kind: 'failed', status: 404, failedAt: c.now() },
      series: null,
      seriesFeeChanges: null,
      eventFeeChanges: null,
    });
    expect(log).toEqual([]);
  });

  it('stops between its requests once its signal is aborted, and makes no request after that', async () => {
    const steps = ['eventWithMarkets', 'series', 'seriesFeeChanges', 'eventFeeChanges'] as const;
    for (const [i, stopAfter] of steps.entries()) {
      const c = clock();
      const log: string[] = [];
      const controller = new AbortController();
      // The signal is aborted while `stopAfter` is in flight, as the last subscription ending would do.
      const client = logged(c, log);
      const wrapped: PricingClient = {
        ...client,
        [stopAfter]: (...args: unknown[]) => {
          controller.abort();
          return (client[stopAfter] as (...a: unknown[]) => unknown)(...args);
        },
      } as PricingClient;
      const r = await readEventView({ client: wrapped, now: c.now }, 'KXTEST-26JAN01', Priority.Interactive, controller.signal);
      const started = log.filter((l) => l.startsWith('start')).length;
      expect(started).toBe(i + 1); // the request in flight finished; none after it was made
      expect(r.event.kind).toBe('read');
      expect([r.series, r.seriesFeeChanges, r.eventFeeChanges].filter((x) => x !== null)).toHaveLength(Math.max(0, i));
    }
  });

  it('makes no request at all when its signal is already aborted, and reads normally without one', async () => {
    const c = clock();
    const log: string[] = [];
    const controller = new AbortController();
    controller.abort();
    const r = await readEventView({ client: logged(c, log), now: c.now }, 'KXTEST-26JAN01', Priority.Interactive, controller.signal);
    expect(log).toEqual([]);
    expect(r).toEqual({ event: { kind: 'failed', status: null, failedAt: c.now() }, series: null, seriesFeeChanges: null, eventFeeChanges: null });
    const live = await readEventView({ client: logged(c, log), now: c.now }, 'KXTEST-26JAN01', Priority.Interactive, new AbortController().signal);
    expect(live.eventFeeChanges?.kind).toBe('read');
  });
});

describe('the past results', () => {
  /** A client serving the two tiers, recording each query and how many pages were asked for. */
  function tiers(c: ReturnType<typeof clock>, live: (CountedList<Market> | Error)[], historical?: (CountedList<Market> | Error)[]) {
    const queries: { tier: string; q: MarketQuery; priority: Priority | undefined }[] = [];
    const livePages = pages<Market>(c, live, 2);
    const histPages = pages<Market>(c, historical ?? [], 3);
    const client = fake({
      markets: (q, priority) => {
        queries.push({ tier: 'live', q, priority });
        return livePages.gen();
      },
      ...(historical
        ? {
            historicalMarkets: (q: MarketQuery, priority?: Priority) => {
              queries.push({ tier: 'historical', q, priority });
              return histPages.gen();
            },
          }
        : {}),
    });
    return { deps: { client, now: c.now }, queries, livePages, histPages };
  }

  /** A tier that was read: its markets and skipped count. */
  function read(tier: PastTier | { kind: 'not-made' }): { markets: SettledMarket[]; skipped: number } {
    if (tier.kind !== 'read') throw new Error(`the tier was ${tier.kind}`);
    return tier;
  }

  it('pages the series\' settled markets, 200 a page, until they come from 10 events or more, and stops there', async () => {
    const c = clock();
    const t = tiers(c, [list(settledEvents(6), 1), list(settledEvents(5, 1, 6), 2), list(settledEvents(5, 1, 100))]); // a third page exists
    const r = await readPastResults(t.deps, 'KXSYNPAST');
    expect(t.queries).toEqual([{ tier: 'live', q: { seriesTicker: 'KXSYNPAST', status: 'settled', limit: PAST_RESULTS_LIMIT }, priority: Priority.Interactive }]);
    expect(t.livePages.log.requested).toBe(2); // 11 events after the second page: no third
    expect(r.readAt).toBe(T0 + 2); // the first reply's time
    expect(r.value.historical).toEqual({ kind: 'not-made' });
    expect(read(r.value.live)).toMatchObject({ markets: { length: 11 }, skipped: 3 }); // both pages' markets and unreadable records
  });

  it('stops at exactly 10 events', async () => {
    const c = clock();
    const t = tiers(c, [list(settledEvents(10))], [list([])]);
    const r = await readPastResults(t.deps, 'KXSYNPAST');
    expect(t.queries.map((q) => q.tier)).toEqual(['live']);
    expect(r.value.historical).toEqual({ kind: 'not-made' });
  });

  it('makes the historical request when the live tier holds 9 events, even when it returns nothing', async () => {
    const c = clock();
    const t = tiers(c, [list(settledEvents(9))], [list([])]);
    const r = await readPastResults(t.deps, 'KXSYNPAST');
    expect(t.queries.map((q) => q.tier)).toEqual(['live', 'historical']);
    expect(t.queries[1]!.q).toEqual({ seriesTicker: 'KXSYNPAST', limit: PAST_RESULTS_LIMIT }); // no other filter: the endpoint's are mutually exclusive
    expect(r.value.historical).toEqual({ kind: 'read', markets: [], skipped: 0 }); // read, and empty: not a failure
    expect(read(r.value.live).markets).toHaveLength(9);
  });

  it('counts events, not markets, and reads at most 20 pages a tier: 20 pages of one event make the historical request', async () => {
    const c = clock();
    const t = tiers(c, [...Array.from({ length: 20 }, () => list(settledEvents(1, 10))), list(settledEvents(12, 1, 1))], [list([])]);
    await readPastResults(t.deps, 'KXSYNPAST');
    expect([t.livePages.log.requested, ...t.queries.map((q) => q.tier)]).toEqual([20, 'live', 'historical']);
  });

  it('doesn\'t count an event whose only market has no settled value, so a tenth such event still makes the request', async () => {
    for (const empty of [{ result: '' }, { expiration_value: '' }]) {
      const c = clock();
      const t = tiers(c, [list([...settledEvents(9), settled('KXSYNPAST-VOID', 0, empty)])], [list([])]);
      const r = await readPastResults(t.deps, 'KXSYNPAST');
      expect(t.queries.map((q) => q.tier)).toEqual(['live', 'historical']);
      // The market is passed on as Kalshi sent it, with its empty field as null, for the core to skip.
      expect(read(r.value.live).markets.find((m) => m.eventTicker === 'KXSYNPAST-VOID')).toEqual({
        ticker: 'KXSYNPAST-VOID-M0',
        eventTicker: 'KXSYNPAST-VOID',
        result: 'result' in empty ? null : 'yes',
        expirationValue: 'expiration_value' in empty ? null : '71',
      });
    }
  });

  it('treats an empty string as no settled value, as the check does, even from a client that kept it instead of making it null', async () => {
    const c = clock();
    const voids = [{ ...settled('KXSYNPAST-V1', 0), result: '' }, { ...settled('KXSYNPAST-V2', 0), expirationValue: '' }] as Market[];
    const t = tiers(c, [list([...settledEvents(8), ...voids])], [list([])]);
    await readPastResults(t.deps, 'KXSYNPAST');
    expect(t.queries.map((q) => q.tier)).toEqual(['live', 'historical']); // 8 events with a value, not 10
  });

  it('reads the historical tier until the two tiers hold 10 events, leaving a ticker found in both for the core to count once', async () => {
    const c = clock();
    const live = settledEvents(6);
    const older = [...settledEvents(5, 1, 6), live[0]!]; // the live tier's first market again
    const t = tiers(c, [list(live, 1)], [list(older, 2), list(settledEvents(3, 1, 50))]);
    const r = await readPastResults(t.deps, 'KXSYNPAST');
    expect(t.histPages.log.requested).toBe(1);
    expect(r.readAt).toBe(T0 + 2); // dated by the first reply, not the historical one (T0 + 5)
    const [l, h] = [read(r.value.live), read(r.value.historical)];
    expect(l.markets.map((m) => m.ticker)).toEqual(live.map((m) => m.ticker));
    expect(h.markets.map((m) => m.ticker)).toEqual(older.map((m) => m.ticker)); // not de-duplicated here
    expect([l.skipped, h.skipped]).toEqual([1, 2]); // each tier's unreadable records
  });

  it('says the historical request failed, keeping the live tier, so the core fails the check', async () => {
    const c = clock();
    const t = tiers(c, [list(settledEvents(6))], [new KalshiHttpError(503, '/historical/markets', 'busy')]);
    const r = await readPastResults(t.deps, 'KXSYNPAST');
    expect(r.value.historical).toEqual({ kind: 'failed', status: 503 });
    expect(read(r.value.live).markets).toHaveLength(6);
  });

  it('says the live request failed, on its first page or a later one, without making the historical one', async () => {
    const oops = new KalshiHttpError(500, '/markets', 'oops');
    for (const live of [[oops], [list(settledEvents(6)), oops]]) {
      const t = tiers(clock(), live, [list(settledEvents(12))]);
      const failed = { value: { seriesTicker: 'KXSYNPAST', live: { kind: 'failed', status: 500 }, historical: { kind: 'not-made' } }, readAt: T0 + 2 * live.length };
      expect([await readPastResults(t.deps, 'KXSYNPAST'), t.queries.map((q) => q.tier)]).toEqual([failed, ['live']]);
    }
  });

  it('reads a list that returned no page at all as a failed tier, not an empty one', async () => {
    const c = clock();
    const t = tiers(c, []);
    expect((await readPastResults(t.deps, 'KXSYNPAST')).value.live).toEqual({ kind: 'failed', status: null });
  });

  it('reads a historical request that returned no page as a failed tier too, keeping the live tier', async () => {
    const c = clock();
    const t = tiers(c, [list(settledEvents(6))], []);
    const r = (await readPastResults(t.deps, 'KXSYNPAST')).value;
    expect(r.historical).toEqual({ kind: 'failed', status: null });
    expect(read(r.live).markets).toHaveLength(6);
    expect(checkPastResults(r, parseExactDecimal('1')!)).toEqual({ ok: false, why: 'read-failed' });
  });

  it('says which series it read, in every outcome', async () => {
    const c = clock();
    const ok = (await readPastResults(tiers(c, [list(settledEvents(12))]).deps, 'KXSYNPAST')).value;
    const older = (await readPastResults(tiers(c, [list(settledEvents(3))], [list([])]).deps, 'KXSYNPAST')).value;
    const down = (await readPastResults(tiers(c, [new Error('x')]).deps, 'KXSYNPAST')).value;
    expect([ok, older, down].map((r) => r.seriesTicker)).toEqual(['KXSYNPAST', 'KXSYNPAST', 'KXSYNPAST']);
  });

  it('hands the check a settled value that is not text as text it counts off the grid, from a market whose result is not text either', async () => {
    const c = clock();
    const odd = [
      settled('KXSYNPAST-N1', 0, { expiration_value: 71 }), // a number where text is expected
      settled('KXSYNPAST-N2', 0, { expiration_value: { v: 71 } }),
    ];
    const t = tiers(c, [list([...odd, ...settledEvents(10)])]);
    const r = (await readPastResults(t.deps, 'KXSYNPAST')).value;
    const one = checkPastResults(r, parseExactDecimal('1')!);
    expect(one).toMatchObject({ ok: false, why: 'off-grid', ticker: 'KXSYNPAST-N1-M0' });
    // A result that is not text still reaches the check as a settled market: its value is checked, not skipped.
    const t2 = tiers(c, [list([settled('KXSYNPAST-R', 0, { result: 7, expiration_value: '71.5' }), ...settledEvents(10)])]);
    const r2 = (await readPastResults(t2.deps, 'KXSYNPAST')).value;
    expect(checkPastResults(r2, parseExactDecimal('1')!)).toMatchObject({ ok: false, why: 'off-grid', ticker: 'KXSYNPAST-R-M0' });
  });

  it('passes each value on as Kalshi\'s text, unparsed, and only the four fields the check needs', async () => {
    const c = clock();
    const values = ['71.5', 'abc', '-3', '7.10', '7.15', '1e3'];
    const markets = values.map((v, i) => settled(`KXSYNPAST-V${i}`, 0, { expiration_value: v, result: i % 2 === 0 ? 'yes' : 'no' }));
    const t = tiers(c, [list([...markets, ...settledEvents(10)])]);
    const l = read((await readPastResults(t.deps, 'KXSYNPAST')).value.live);
    expect(l.markets.slice(0, values.length).map((m) => m.expirationValue)).toEqual(values);
    expect(Object.keys(l.markets[0]!).sort()).toEqual(['eventTicker', 'expirationValue', 'result', 'ticker']);
  });
});

describe('through the real client', () => {
  /** A fake fetch that plays back JSON bodies in order and records the URLs. */
  function http(bodies: unknown[]) {
    const urls: URL[] = [];
    const fetch = async (url: string): Promise<Response> => {
      urls.push(new URL(url));
      const body = bodies.shift();
      if (body === undefined) throw new Error(`unexpected request to ${url}`);
      if (body instanceof Error) throw body;
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const client: PricingClient = new KalshiPublicClient({ environment: 'production', fetch, limiter: { acquire: async () => undefined }, sleep: async () => undefined, maxRetries: 0 });
    return { client, urls };
  }

  it('sends series_ticker, status=settled and limit=200 to the live tier, following its cursor, and series_ticker alone to the historical one', async () => {
    const live = Array.from({ length: 9 }, (_, i) => syntheticMarket({ ticker: `KXSYNPAST-E${i}-M0`, event_ticker: `KXSYNPAST-E${i}`, status: 'finalized', result: 'no', expiration_value: '70' }));
    const old = [syntheticMarket({ ticker: 'KXSYNPAST-OLD-M0', event_ticker: 'KXSYNPAST-OLD', status: 'finalized', result: 'yes', expiration_value: '72' })];
    const h = http([
      { markets: live, cursor: 'more-live' },
      { markets: [], cursor: '' },
      { markets: old, cursor: 'more-old' },
    ]);
    const r = await readPastResults({ client: h.client, now: () => T0 }, 'KXSYNPAST');
    expect(h.urls.map((u) => u.pathname)).toEqual(['/trade-api/v2/markets', '/trade-api/v2/markets', '/trade-api/v2/historical/markets']);
    const [l, more, o] = h.urls.map((u) => Object.fromEntries(u.searchParams));
    expect([l, more]).toEqual([{ series_ticker: 'KXSYNPAST', status: 'settled', limit: '200', mve_filter: 'exclude' }, { ...l, cursor: 'more-live' }]);
    expect(o).toEqual({ series_ticker: 'KXSYNPAST', limit: '200' }); // no combo filter: Kalshi refuses it beside series_ticker (2026-11-12)
    expect(r.value.live).toMatchObject({ kind: 'read', skipped: 0 });
    expect(r.value.historical).toMatchObject({ kind: 'read', skipped: 0, markets: [{ ticker: 'KXSYNPAST-OLD-M0', expirationValue: '72' }] });
  });

  it('reads the event with its markets, the series\' changes with show_historical, and every page of the event\'s changes', async () => {
    const h = http([
      { event: { ...syntheticEvent(), markets: [syntheticMarket({ is_provisional: true })] } },
      { series_fee_change_arr: [syntheticSeriesFeeChange(), syntheticSeriesFeeChange({ id: 'bad', fee_multiplier: 'x' })] },
      { event_fee_changes: [syntheticEventFeeChange({ id: 'e1' })], cursor: 'c1' },
      { event_fee_changes: [syntheticEventFeeChange({ id: 'e2' })], cursor: '' },
    ]);
    const deps = { client: h.client, now: () => T0 };
    const event = await readEvent(deps, 'KXTEST-26JAN01');
    const seriesChanges = await readSeriesFeeChanges(deps, 'KXTEST');
    const eventChanges = await readEventFeeChanges(deps, 'KXTEST-26JAN01');
    expect(event.kind === 'read' && event.value.markets.map((m) => m.isProvisional)).toEqual([true]);
    expect(Object.fromEntries(h.urls[1]!.searchParams)).toEqual({ series_ticker: 'KXTEST', show_historical: 'true' });
    expect(seriesChanges.kind === 'read' && seriesChanges.value.skipped).toBe(1);
    expect(h.urls[3]!.searchParams.get('cursor')).toBe('c1');
    expect(eventChanges.kind === 'read' && eventChanges.value.map((ch) => ch.id)).toEqual(['e1', 'e2']);
  });
});
