import { afterEach, describe, expect, it, vi } from 'vitest';
import { KalshiHttpError } from '../kalshi/client';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import { syntheticEvent, syntheticMarket, syntheticSeries } from '../kalshi/fixtures';
import { parseEventWithMarkets, parseSeries } from '../kalshi/parse';
import { Priority } from '../kalshi/rate-limiter';
import type { CountedList, EventFeeChange, SeriesFeeChange } from '../kalshi/types';
import { feeOfMarket, type FeeClient } from './order-fee';

// SYNTHETIC data only: tickers and values are invented.

const T = 1_800_000_000;
const MARKET = 'KXTEST-26JAN01-T50';
const EVENT = 'KXTEST-26JAN01';
const SERIES = 'KXTEST';

function list<T>(items: T[], skipped = 0): CountedList<T> {
  return Object.assign(items, { skipped });
}

const seriesChange = (id: string, scheduledTs: number, feeType: string, feeMultiplier: string): SeriesFeeChange => ({
  id,
  seriesTicker: SERIES,
  feeType,
  feeMultiplier,
  scheduledTs,
});

const eventChange = (id: string, scheduledTs: number, feeType: string | null, multiplier: string | null): EventFeeChange => ({
  id,
  eventTicker: EVENT,
  seriesTicker: SERIES,
  feeTypeOverride: feeType,
  feeMultiplierOverride: multiplier,
  scheduledTs,
});

interface Setup {
  market?: () => Promise<Record<string, unknown>>;
  eventOverrides?: Record<string, unknown>;
  seriesOverrides?: Record<string, unknown>;
  seriesFeeChanges?: () => Promise<CountedList<SeriesFeeChange>>;
  eventFeeChangePages?: () => AsyncIterable<CountedList<EventFeeChange>>;
  eventWithMarkets?: FeeClient['eventWithMarkets'];
  series?: FeeClient['series'];
}

/** A fake client with a call log: each entry is `[method, argument, priority]`. */
function fake(s: Setup = {}): { client: FeeClient; calls: [string, unknown, Priority | undefined][] } {
  const calls: [string, unknown, Priority | undefined][] = [];
  const client: FeeClient = {
    marketRaw: async (ticker, priority) => {
      calls.push(['marketRaw', ticker, priority]);
      return s.market === undefined ? { event_ticker: EVENT } : s.market();
    },
    eventWithMarkets:
      s.eventWithMarkets ??
      (async (ticker, priority) => {
        calls.push(['eventWithMarkets', ticker, priority]);
        return parseEventWithMarkets({ event: { ...syntheticEvent({ event_ticker: ticker, ...s.eventOverrides }), markets: [syntheticMarket()] } });
      }),
    series:
      s.series ??
      (async (ticker, priority) => {
        calls.push(['series', ticker, priority]);
        return parseSeries(syntheticSeries({ fee_type: 'quadratic', fee_multiplier: 0.07, ...s.seriesOverrides }));
      }),
    seriesFeeChanges: async (q, priority) => {
      calls.push(['seriesFeeChanges', q, priority]);
      return s.seriesFeeChanges === undefined ? list([]) : s.seriesFeeChanges();
    },
    eventFeeChanges: (q, priority) => {
      calls.push(['eventFeeChanges', q, priority]);
      return s.eventFeeChangePages === undefined
        ? (async function* () {
            yield list<EventFeeChange>([]);
          })()
        : s.eventFeeChangePages();
    },
    markets: () => {
      throw new Error('unexpected call: markets');
    },
    historicalMarkets: () => {
      throw new Error('unexpected call: historicalMarkets');
    },
  };
  return { client, calls };
}

const at = (seconds: number, extraMs = 0) => (): number => seconds * 1000 + extraMs;
const ms = (seconds: number): number => seconds * 1000;
const dec = (text: string): ExactDecimal => {
  const d = parseExactDecimal(text);
  if (d === null) throw new Error('bad decimal in the test');
  return d;
};

afterEach(() => {
  vi.useRealTimers();
});

describe('feeOfMarket: the market\'s event', () => {
  it('reads the market, then the event it names, with background priority', async () => {
    const f = fake();
    await feeOfMarket(f.client, MARKET, at(T));
    expect(f.calls).toEqual([
      ['marketRaw', MARKET, Priority.Background],
      ['eventWithMarkets', EVENT, Priority.Background],
      ['series', SERIES, Priority.Background],
      ['seriesFeeChanges', { seriesTicker: SERIES, showHistorical: true }, Priority.Background],
      ['eventFeeChanges', { eventTicker: EVENT }, Priority.Background],
    ]);
  });

  it('gives the priority it is given to every read: the market read and the event view\'s four', async () => {
    const f = fake();
    await feeOfMarket(f.client, MARKET, at(T), Priority.Interactive);
    expect(f.calls.map((c) => c[0])).toEqual(['marketRaw', 'eventWithMarkets', 'series', 'seriesFeeChanges', 'eventFeeChanges']);
    expect(f.calls.map((c) => c[2])).toEqual([Priority.Interactive, Priority.Interactive, Priority.Interactive, Priority.Interactive, Priority.Interactive]);
    expect(Priority.Interactive).not.toBe(Priority.Background);
  });

  it('gives Background to every read when no priority is given, and when undefined is', async () => {
    const f = fake();
    await feeOfMarket(f.client, MARKET, at(T));
    expect(f.calls).toHaveLength(5);
    expect(f.calls.every((c) => c[2] === Priority.Background)).toBe(true);
    const g = fake();
    await feeOfMarket(g.client, MARKET, at(T), undefined);
    expect(g.calls.every((c) => c[2] === Priority.Background)).toBe(true);
  });

  it('reads the event the market names, not a fixed one', async () => {
    const f = fake({ market: async () => ({ event_ticker: 'KXOTHER-27FEB02' }) });
    const r = await feeOfMarket(f.client, 'KXOTHER-27FEB02-T10', at(T));
    expect(r?.eventTicker).toBe('KXOTHER-27FEB02');
    expect(f.calls[1]).toEqual(['eventWithMarkets', 'KXOTHER-27FEB02', Priority.Background]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['missing', {}],
    ['empty', { event_ticker: '' }],
    ['null', { event_ticker: null }],
    ['a number', { event_ticker: 5 }],
    ['an object', { event_ticker: { a: 1 } }],
    ['an array', { event_ticker: [EVENT] }],
    ['a boolean', { event_ticker: true }],
  ])('is undefined when the market\'s event_ticker is %s, and reads nothing more', async (_name, market) => {
    const f = fake({ market: async () => market });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
    expect(f.calls.map((c) => c[0])).toEqual(['marketRaw']);
  });

  it('is undefined when the market read throws', async () => {
    const f = fake({
      market: async () => {
        throw new KalshiHttpError(404, '/markets/X', 'not found');
      },
    });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
    expect(f.calls.map((c) => c[0])).toEqual(['marketRaw']);
  });

  it('is undefined when the market read returns nothing usable', async () => {
    const f = fake({ market: async () => null as unknown as Record<string, unknown> });
    await expect(feeOfMarket(f.client, MARKET, at(T))).resolves.toBeUndefined();
  });
});

describe('feeOfMarket: the fee in force', () => {
  it('gives the series\' fee when the event has no override and nothing is listed', async () => {
    const r = await feeOfMarket(fake().client, MARKET, at(T));
    expect(r?.eventTicker).toBe(EVENT);
    expect(r?.largestSince(ms(T))).toEqual(dec('0.07'));
    expect(r?.largestSince(ms(T - 1_000_000))).toEqual(dec('0.07'));
  });

  it('answers only the event\'s ticker and largestSince, nothing of the fee itself', async () => {
    const r = await feeOfMarket(fake().client, MARKET, at(T));
    expect(Object.keys(r ?? {}).sort()).toEqual(['eventTicker', 'largestSince']);
  });

  it('gives the event override when the event has one, and does not count the series\' fee beside it', async () => {
    const f = fake({ eventOverrides: { fee_type_override: 'quadratic_with_maker_fees', fee_multiplier_override: 0.5 } });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.eventTicker).toBe(EVENT);
    expect(r?.largestSince(ms(T))).toEqual(dec('0.5'));
  });

  it('counts the multiplier in force and the row\'s when a change in effect replaces it, once the change is behind the time', async () => {
    const f = fake({ seriesFeeChanges: async () => list([seriesChange('s1', T - 30, 'quadratic_with_maker_fees', '0.5')]) });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.largestSince(ms(T + 1000))).toEqual(dec('0.5'));
  });

  it('is undefined from a time before the first listed change: the value before it is nowhere', async () => {
    const f = fake({ seriesFeeChanges: async () => list([seriesChange('s1', T - 30, 'quadratic', '0.5')]) });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r).toBeDefined();
    expect(r?.largestSince(ms(T))).toBeUndefined();
    expect(r?.largestSince(ms(T - 1000))).toBeUndefined();
  });

  it('counts a change scheduled after now, both levels, as a value that may be in force', async () => {
    const f = fake({
      seriesFeeChanges: async () => list([seriesChange('s0', T - 5000, 'quadratic', '0.07'), seriesChange('s1', T + 900, 'quadratic', '0.5')]),
    });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.largestSince(ms(T))).toEqual(dec('0.5'));
    // The event level: an event change to a larger multiplier, scheduled, beside an earlier one.
    const g = fake({
      eventFeeChangePages: () =>
        (async function* () {
          yield list([eventChange('e0', T - 5000, 'quadratic', '0.01'), eventChange('e1', T + 600, 'quadratic', '0.9')]);
        })(),
    });
    const r2 = await feeOfMarket(g.client, MARKET, at(T));
    expect(r2?.largestSince(ms(T))).toEqual(dec('0.9'));
  });

  it('prices a change scheduled after the read with none listed at or before the time: the row holds, and the change may come', async () => {
    const f = fake({ seriesFeeChanges: async () => list([seriesChange('s1', T + 900, 'quadratic', '0.5')]) });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.eventTicker).toBe(EVENT);
    // the larger of the row (0.07) and the change (0.5)
    expect(r?.largestSince(ms(T))).toEqual(dec('0.5'));
    expect(r?.largestSince(ms(T - 1_000_000))).toEqual(dec('0.5'));
    // a smaller change leaves the row's
    const g = fake({ seriesFeeChanges: async () => list([seriesChange('s1', T + 900, 'quadratic', '0.01')]) });
    expect(await feeOfMarket(g.client, MARKET, at(T)).then((m) => m?.largestSince(ms(T)))).toEqual(dec('0.07'));
  });

  it('is undefined when a change after the time is already past at the read and none is listed at or before the time', async () => {
    const f = fake({ seriesFeeChanges: async () => list([seriesChange('s1', T - 30, 'quadratic', '0.5')]) });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.eventTicker).toBe(EVENT);
    expect(r?.largestSince(ms(T))).toBeUndefined();
  });

  it('is undefined for a change at the read time exactly, and priced for one a second later', async () => {
    const atRead = fake({ seriesFeeChanges: async () => list([seriesChange('s1', T, 'quadratic', '0.5')]) });
    expect((await feeOfMarket(atRead.client, MARKET, at(T)))?.largestSince(ms(T))).toBeUndefined();
    const after = fake({ seriesFeeChanges: async () => list([seriesChange('s1', T + 1, 'quadratic', '0.5')]) });
    expect((await feeOfMarket(after.client, MARKET, at(T)))?.largestSince(ms(T))).toEqual(dec('0.5'));
  });

  it('is undefined for a past change after the time even when a scheduled one follows, and defined once an earlier change is listed', async () => {
    const noEarlier = fake({
      seriesFeeChanges: async () => list([seriesChange('s1', T - 30, 'quadratic', '0.2'), seriesChange('s2', T + 900, 'quadratic', '0.5')]),
    });
    expect((await feeOfMarket(noEarlier.client, MARKET, at(T)))?.largestSince(ms(T))).toBeUndefined();
    const earlier = fake({
      seriesFeeChanges: async () =>
        list([seriesChange('s0', T - 5000, 'quadratic', '0.07'), seriesChange('s1', T - 30, 'quadratic', '0.2'), seriesChange('s2', T + 900, 'quadratic', '0.5')]),
    });
    expect((await feeOfMarket(earlier.client, MARKET, at(T)))?.largestSince(ms(T))).toEqual(dec('0.5'));
  });

  it('reads every page of the event\'s changes', async () => {
    const f = fake({
      eventFeeChangePages: () =>
        (async function* () {
          yield list([eventChange('e0', T - 5000, 'quadratic', '0.2')]);
          yield list([eventChange('e1', T + 600, 'quadratic', '0.3'), eventChange('e2', T + 700, 'quadratic', '0.9')]);
        })(),
    });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.largestSince(ms(T))).toEqual(dec('0.9'));
  });
});

describe('feeOfMarket: the largest multiplier since a time', () => {
  // The series: 0.07 until T - 1000 s, then 0.02 (the row says 0.02). The time is taken CHANGE_MARGIN (60 s) early.
  const C = T - 1000;
  const past = () =>
    fake({
      seriesOverrides: { fee_multiplier: 0.02 },
      seriesFeeChanges: async () => list([seriesChange('s0', T - 5000, 'quadratic', '0.07'), seriesChange('s1', C, 'quadratic', '0.02')]),
    });

  it('counts the old multiplier from a time before a past change, and not from a time after it', async () => {
    const r = await feeOfMarket(past().client, MARKET, at(T));
    expect(r?.largestSince(ms(T - 3000))).toEqual(dec('0.07'));
    expect(r?.largestSince(ms(C - 30))).toEqual(dec('0.07'));
    expect(r?.largestSince(ms(C + 600))).toEqual(dec('0.02'));
    expect(r?.largestSince(ms(T))).toEqual(dec('0.02'));
  });

  it('takes the time a minute early: the change is in force from a minute after it', async () => {
    const r = await feeOfMarket(past().client, MARKET, at(T));
    expect(r?.largestSince(ms(C + 59))).toEqual(dec('0.07'));
    expect(r?.largestSince(ms(C + 60))).toEqual(dec('0.02'));
  });

  it('reads the time in whole seconds, rounded down, at the boundary', async () => {
    const r = await feeOfMarket(past().client, MARKET, at(T));
    // C + 60 s is the first second at which the change is behind the (early) start.
    expect(r?.largestSince(ms(C + 60) - 1)).toEqual(dec('0.07'));
    expect(r?.largestSince(ms(C + 60))).toEqual(dec('0.02'));
    expect(r?.largestSince(ms(C + 60) + 999)).toEqual(dec('0.02'));
    expect(r?.largestSince(ms(C + 60) + 1000)).toEqual(dec('0.02'));
    expect(r?.largestSince(ms(C + 59) + 999)).toEqual(dec('0.07'));
  });

  it('gives the same answer for any fraction of a second', async () => {
    const r = await feeOfMarket(past().client, MARKET, at(T));
    for (const extra of [0, 1, 500, 999]) {
      expect(r?.largestSince(ms(T - 3000) + extra)).toEqual(dec('0.07'));
      expect(r?.largestSince(ms(T) + extra)).toEqual(dec('0.02'));
    }
  });

  it('is undefined from a time from which an earlier value can\'t be priced, and defined once past it', async () => {
    const f = fake({
      seriesFeeChanges: async () => list([seriesChange('s0', T - 5000, 'flat', '0.5'), seriesChange('s1', C, 'quadratic', '0.07')]),
    });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.largestSince(ms(T - 3000))).toBeUndefined();
    expect(r?.largestSince(ms(T))).toEqual(dec('0.07'));
  });

  it('is undefined for a fromMs that is not finite', async () => {
    const r = await feeOfMarket(fake().client, MARKET, at(T));
    expect(r?.largestSince(Number.NaN)).toBeUndefined();
    expect(r?.largestSince(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(r?.largestSince(Number.NEGATIVE_INFINITY)).toBeUndefined();
    expect(r?.largestSince(ms(T))).toEqual(dec('0.07'));
  });

  it('rounds a time before 1970 down, not toward zero', async () => {
    // The series' row 0.07 (read at T, the change below is outside its window): 0.9 until second -5000, then 0.01 from second -61.
    const f = fake({
      seriesFeeChanges: async () => list([seriesChange('s0', -5000, 'quadratic', '0.9'), seriesChange('s1', -61, 'quadratic', '0.01')]),
    });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    // -1001 ms is second -2 rounded down (start -62: the change at -61 is after it, so the one at -5000 is in force and counts), not -1
    expect(r?.largestSince(-1001)).toEqual(dec('0.9'));
    expect(r?.largestSince(-1500)).toEqual(dec('0.9'));
    // -1000 ms is second -1 exactly (start -61: the change at -61 is the one in force; the one at -5000 is older)
    expect(r?.largestSince(-1000)).toEqual(dec('0.07'));
    expect(r?.largestSince(-500)).toEqual(dec('0.07'));
  });

  it('keeps the fee in force when a listed value ties with it: the scale of the fee in force, not of a listed value', async () => {
    // the change at T - 30 (in force: after the row's window start) is 0.070 and the row says 0.07; from T + 30 the change is the value at the start
    const f = fake({ seriesFeeChanges: async () => list([seriesChange('s1', T - 30, 'quadratic', '0.070')]) });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.largestSince(ms(T + 30))).toEqual({ units: 70n, scale: 3 });
    expect(r?.largestSince(ms(T + 1000))).toEqual({ units: 70n, scale: 3 });
  });

  it('is independent of the clock after the answer: it reads the lists it was built from', async () => {
    let now = T * 1000;
    const r = await feeOfMarket(past().client, MARKET, () => now);
    now += 10 * 3600 * 1000;
    expect(r?.largestSince(ms(T - 3000))).toEqual(dec('0.07'));
  });
});

describe('feeOfMarket: the series\' fee counts only when the event may have no override', () => {
  const quiet = { fee_type_override: 'quadratic', fee_multiplier_override: 0.01 };

  it('does not count the series\' larger fee while the event has an override and always did', async () => {
    const f = fake({
      eventOverrides: quiet,
      eventFeeChangePages: () =>
        (async function* () {
          yield list([eventChange('e0', T - 5000, 'quadratic', '0.01')]);
        })(),
    });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.largestSince(ms(T))).toEqual(dec('0.01'));
    expect(r?.largestSince(ms(T - 4000))).toEqual(dec('0.01'));
  });

  it('does not count it with an override on the row and no changes', async () => {
    const r = await feeOfMarket(fake({ eventOverrides: quiet }).client, MARKET, at(T));
    expect(r?.largestSince(ms(T))).toEqual(dec('0.01'));
  });

  it('counts it when a scheduled change removes the override', async () => {
    const f = fake({
      eventOverrides: quiet,
      eventFeeChangePages: () =>
        (async function* () {
          yield list([eventChange('e0', T - 5000, 'quadratic', '0.01'), eventChange('e1', T + 600, null, null)]);
        })(),
    });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.largestSince(ms(T))).toEqual(dec('0.07'));
  });

  it('counts it when the event had no override at the start of the time, though it has one now', async () => {
    const f = fake({
      eventOverrides: quiet,
      eventFeeChangePages: () =>
        (async function* () {
          yield list([eventChange('e0', T - 5000, null, null), eventChange('e1', T - 1000, 'quadratic', '0.01')]);
        })(),
    });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.largestSince(ms(T - 3000))).toEqual(dec('0.07'));
    expect(r?.largestSince(ms(T))).toEqual(dec('0.01'));
  });

  it('counts it when the event has no override at all', async () => {
    const r = await feeOfMarket(fake().client, MARKET, at(T));
    expect(r?.largestSince(ms(T))).toEqual(dec('0.07'));
  });

  it('is undefined when the series\' value that counts can\'t be priced', async () => {
    const f = fake({
      seriesFeeChanges: async () => list([seriesChange('s0', T - 5000, 'quadratic', '0.07'), seriesChange('s1', T + 900, 'flat', '0.5')]),
    });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.eventTicker).toBe(EVENT);
    expect(r?.largestSince(ms(T))).toBeUndefined();
  });

  it('is undefined when the event\'s listed value can\'t be priced', async () => {
    const f = fake({
      eventOverrides: quiet,
      eventFeeChangePages: () =>
        (async function* () {
          yield list([eventChange('e0', T - 5000, 'quadratic', '0.01'), eventChange('e1', T + 600, 'flat', '0.5')]);
        })(),
    });
    const r = await feeOfMarket(f.client, MARKET, at(T));
    expect(r?.largestSince(ms(T))).toBeUndefined();
  });
});

describe('feeOfMarket: the clock', () => {
  // A flat fee in force is held back; one still ahead is not (it only makes largestSince undefined).
  const flatAt = (ts: number) => ({ seriesFeeChanges: async () => list([seriesChange('s0', T - 5000, 'quadratic', '0.07'), seriesChange('s1', ts, 'flat', '0.5')]) });

  it('is the injected one: a change in its past is in force, one in its future is scheduled', async () => {
    expect(await feeOfMarket(fake(flatAt(T - 30)).client, MARKET, at(T))).toBeUndefined();
    const earlier = await feeOfMarket(fake(flatAt(T - 30)).client, MARKET, at(T - 100));
    expect(earlier?.eventTicker).toBe(EVENT);
    expect(earlier?.largestSince(ms(T - 100))).toBeUndefined(); // the scheduled flat fee can't be priced
  });

  it('is read in whole seconds, rounded down', async () => {
    // At T + 0.999 s the change at T + 1 is still ahead; one at T is in force.
    expect(await feeOfMarket(fake(flatAt(T + 1)).client, MARKET, at(T, 999))).toMatchObject({ eventTicker: EVENT });
    expect(await feeOfMarket(fake(flatAt(T)).client, MARKET, at(T, 999))).toBeUndefined();
  });

  it('is Date.now when none is given', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T * 1000);
    expect(await feeOfMarket(fake(flatAt(T - 30)).client, MARKET)).toBeUndefined();
    vi.setSystemTime((T - 100) * 1000);
    expect(await feeOfMarket(fake(flatAt(T - 30)).client, MARKET)).toMatchObject({ eventTicker: EVENT });
  });

  it('holds the fee back once the rows are over an hour old, and not at exactly an hour', async () => {
    // The clock jumps while the series is read: the event row, read before, is then that old.
    const withJump = (seconds: number) => {
      let ms = T * 1000;
      const f = fake({
        series: async () => {
          ms += seconds * 1000;
          return parseSeries(syntheticSeries({ fee_type: 'quadratic', fee_multiplier: 0.07 }));
        },
      });
      return feeOfMarket(f.client, MARKET, () => ms);
    };
    expect(await withJump(3600)).toMatchObject({ eventTicker: EVENT });
    expect(await withJump(3601)).toBeUndefined();
    // the clock is in whole seconds, rounded down: a row 3600.5 s old by the milliseconds is 3600 whole seconds old, so not old yet
    expect(await withJump(3600.5)).toMatchObject({ eventTicker: EVENT });
    expect(await withJump(3600.999)).toMatchObject({ eventTicker: EVENT });
  });
});

describe('feeOfMarket: a fee the rules hold back', () => {
  it('is undefined for a flat series fee', async () => {
    expect(await feeOfMarket(fake({ seriesOverrides: { fee_type: 'flat' } }).client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined for a flat event override', async () => {
    const f = fake({ eventOverrides: { fee_type_override: 'flat', fee_multiplier_override: 1 } });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined for a type it does not know', async () => {
    expect(await feeOfMarket(fake({ seriesOverrides: { fee_type: 'mystery' } }).client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined for a negative multiplier', async () => {
    expect(await feeOfMarket(fake({ seriesOverrides: { fee_multiplier: -1 } }).client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined for a multiplier that is missing', async () => {
    const f = fake({ seriesOverrides: { fee_multiplier: undefined } });
    // A series row without a multiplier is refused by the parser or read as empty: either way no fee.
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined for an override with one half only', async () => {
    const f = fake({ eventOverrides: { fee_type_override: 'quadratic' } });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined when a fee-change list skipped an entry it could not read', async () => {
    expect(await feeOfMarket(fake({ seriesFeeChanges: async () => list([], 1) }).client, MARKET, at(T))).toBeUndefined();
    const f = fake({
      eventFeeChangePages: () =>
        (async function* () {
          yield list<EventFeeChange>([], 1);
        })(),
    });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined when the series read is not the event\'s series', async () => {
    const f = fake({ seriesOverrides: { ticker: 'KXOTHER' } });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
  });
});

describe('feeOfMarket: a read that fails', () => {
  const boom = (status: number) => new KalshiHttpError(status, '/x', 'failed');

  it('is undefined when the event read fails, and reads nothing more', async () => {
    const f = fake({
      eventWithMarkets: async (ticker, priority) => {
        void ticker;
        void priority;
        throw boom(404);
      },
    });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined when the series read fails', async () => {
    const f = fake({
      series: async () => {
        throw boom(500);
      },
    });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined when the series fee-change read fails', async () => {
    const f = fake({
      seriesFeeChanges: async () => {
        throw boom(503);
      },
    });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined when an event fee-change page fails, even after a good one', async () => {
    const f = fake({
      eventFeeChangePages: () =>
        (async function* () {
          yield list<EventFeeChange>([]);
          throw boom(502);
        })(),
    });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
  });

  it('is undefined for a network failure', async () => {
    const f = fake({
      series: async () => {
        throw new Error('socket hang up');
      },
    });
    expect(await feeOfMarket(f.client, MARKET, at(T))).toBeUndefined();
  });

  it('never throws, even when the clock does', async () => {
    const f = fake();
    await expect(
      feeOfMarket(f.client, MARKET, () => {
        throw new Error('clock');
      }),
    ).resolves.toBeUndefined();
  });
});
