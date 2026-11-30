/** The ladder's reads, against invented events and a fake client (no real data). */
import { describe, expect, it } from 'vitest';
import { syntheticEvent, syntheticMarket } from '../kalshi/fixtures';
import { parseEventWithMarkets } from '../kalshi/parse';
import { Priority } from '../kalshi/rate-limiter';
import type { EventWithMarkets } from '../kalshi/types';
import { createLadderReads, EVENT_CANDLE_CAP, type LadderCandleBar, type LadderClient } from './ladder-reads';

const SERIES = 'KXSYNHIGH';
const T0 = 1_800_000_000; // a Unix second that is on the hour (1_800_000_000 / 3600 = 500_000)

const iso = (ts: number): string => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');

interface MarketSpec {
  k: string;
  closeTs?: number | null;
  bid?: string;
  ask?: string;
  status?: string;
  strike?: { type: string; floor?: number; cap?: number };
}

function event(ticker: string, markets: MarketSpec[], over: { title?: string; skipUnreadable?: boolean } = {}): EventWithMarkets {
  const raw = {
    event: syntheticEvent({ event_ticker: ticker, series_ticker: SERIES, title: over.title ?? `Title of ${ticker}`, sub_title: 'On a day' }),
    markets: [
      ...markets.map((m) =>
        syntheticMarket({
          ticker: `${ticker}-${m.k}`,
          event_ticker: ticker,
          yes_sub_title: `Outcome ${m.k}`,
          status: m.status ?? 'active',
          yes_bid_dollars: m.bid ?? '0.4000',
          yes_ask_dollars: m.ask ?? '0.4600',
          ...(m.closeTs === null ? { close_time: null } : { close_time: iso(m.closeTs ?? T0) }),
          ...(m.strike ? { strike_type: m.strike.type, floor_strike: m.strike.floor ?? null, cap_strike: m.strike.cap ?? null } : {}),
        }),
      ),
      ...(over.skipUnreadable ? [42] : []),
    ],
  };
  return parseEventWithMarkets(raw);
}

interface ListCall {
  seriesTicker: string;
  status: 'unopened' | 'open';
  limit: number;
  minCloseTs?: number;
  priority?: Priority;
}

/**
 * `skipped` is the number of whole events each read couldn't read. The fake reports what the parser does: that number plus every
 * listed event's unreadable markets, in one count.
 */
function listClient(lists: { unopened?: EventWithMarkets[] | Error; open?: EventWithMarkets[] | Error }, skipped = { unopened: 0, open: 0 }) {
  const calls: ListCall[] = [];
  const client: LadderClient = {
    eventsWithMarkets: async (q, priority) => {
      calls.push({ ...q, priority });
      const got = lists[q.status] ?? [];
      if (got instanceof Error) throw got;
      return { events: got, skipped: skipped[q.status] + got.reduce((n, e) => n + e.skipped, 0) };
    },
    eventCandles: async () => {
      throw new Error('not used');
    },
  };
  return { client, calls };
}

const live = () => new AbortController().signal;

describe('nextEvents', () => {
  it('reads the not-yet-open and the open events, 4 each, at the priority it was given', async () => {
    const { client, calls } = listClient({});
    await createLadderReads(client, Priority.Interactive).nextEvents(SERIES, null, null, 3, live());
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.status).sort()).toEqual(['open', 'unopened']);
    for (const c of calls) expect(c).toMatchObject({ seriesTicker: SERIES, limit: 4, priority: Priority.Interactive });
    expect(calls.every((c) => !('minCloseTs' in c))).toBe(true);
  });

  it('asks Kalshi only for events closing after the event in view, in both reads, when it is given its close', async () => {
    const { client, calls } = listClient({});
    await createLadderReads(client).nextEvents(SERIES, `${SERIES}-V`, T0 + 900, 3, live());
    expect(calls.map((c) => [c.status, c.minCloseTs]).sort()).toEqual([
      ['open', T0 + 900],
      ['unopened', T0 + 900],
    ]);
  });

  it('still leaves the event in view out when Kalshi lists it despite the close filter', async () => {
    const { client } = listClient({ unopened: [E('V', T0 + 900), E('N', T0 + 1800)] });
    const { events } = await createLadderReads(client).nextEvents(SERIES, `${SERIES}-V`, T0 + 900, 3, live());
    expect(events.map((e) => e.eventTicker)).toEqual([`${SERIES}-N`]);
  });

  const E = (t: string, closeTs: number | null) => event(`${SERIES}-${t}`, [{ k: 'A', closeTs }, { k: 'B', closeTs }]);

  it.each([
    {
      name: 'merges the two reads and sorts by close, earliest first',
      unopened: [E('U2', T0 + 300), E('U1', T0 + 200)],
      open: [E('O1', T0 + 100), E('O2', T0 + 250)],
      exclude: null,
      limit: 3,
      want: ['O1', 'U1', 'O2'],
    },
    {
      name: 'takes at most the limit',
      unopened: [E('U1', T0 + 200)],
      open: [E('O1', T0 + 100)],
      exclude: null,
      limit: 1,
      want: ['O1'],
    },
    {
      name: 'leaves out the excluded event, wherever it is listed',
      unopened: [E('U1', T0 + 200)],
      open: [E('O1', T0 + 100), E('O2', T0 + 150)],
      exclude: `${SERIES}-O1`,
      limit: 3,
      want: ['O2', 'U1'],
    },
    {
      name: 'leaves out the excluded event when only the not-yet-open list has it',
      unopened: [E('U1', T0 + 100), E('U2', T0 + 200)],
      open: [E('O1', T0 + 150)],
      exclude: `${SERIES}-U1`,
      limit: 3,
      want: ['O1', 'U2'],
    },
    {
      name: 'counts an event both reads list once, so it does not use up a second place of the limit',
      unopened: [E('X', T0 + 100), E('Y', T0 + 200)],
      open: [E('X', T0 + 100)],
      exclude: null,
      limit: 2,
      want: ['X', 'Y'],
    },
    {
      name: 'puts an event with no close last, then orders ties by ticker',
      unopened: [E('NONE', null), E('B', T0 + 100)],
      open: [E('A', T0 + 100), E('C', T0 + 50), E('AAA', null)],
      exclude: null,
      limit: 3,
      want: ['C', 'A', 'B'],
    },
    {
      name: 'puts events with no close after all the others when there is room',
      unopened: [E('Z', null), E('Y', null)],
      open: [E('A', T0 + 100)],
      exclude: null,
      limit: 3,
      want: ['A', 'Y', 'Z'],
    },
  ])('$name', async ({ unopened, open, exclude, limit, want }) => {
    const { client } = listClient({ unopened, open });
    const { events: got } = await createLadderReads(client).nextEvents(SERIES, exclude, null, limit, live());
    expect(got.map((e) => e.eventTicker.slice(SERIES.length + 1))).toEqual(want);
  });

  it('keeps the open entry of an event that both reads list', async () => {
    const asUnopened = event(`${SERIES}-X`, [{ k: 'A', closeTs: T0 + 10, status: 'initialized', bid: '0.0000', ask: '1.0000' }]);
    const asOpen = event(`${SERIES}-X`, [{ k: 'A', closeTs: T0 + 10, status: 'active', bid: '0.3000', ask: '0.3400' }]);
    const { client } = listClient({ unopened: [asUnopened], open: [asOpen] });
    const { events: got } = await createLadderReads(client).nextEvents(SERIES, null, null, 3, live());
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ listed: 'open', markets: [{ status: 'active', yesBid: 3000, yesAsk: 3400 }] });
  });

  it('says which read each event came from', async () => {
    const { client } = listClient({ unopened: [E('U', T0 + 2)], open: [E('O', T0 + 1)] });
    const { events: got } = await createLadderReads(client).nextEvents(SERIES, null, null, 3, live());
    expect(got.map((e) => [e.eventTicker.slice(SERIES.length + 1), e.listed])).toEqual([['O', 'open'], ['U', 'unopened']]);
  });

  it("takes an event's close as the earliest of its markets' closes, ignoring a market with none", async () => {
    const e = event(`${SERIES}-M`, [{ k: 'A', closeTs: T0 + 500 }, { k: 'B', closeTs: T0 + 100 }, { k: 'C', closeTs: null }]);
    const { client } = listClient({ open: [e] });
    const {
      events: [got],
    } = await createLadderReads(client).nextEvents(SERIES, null, null, 3, live());
    expect(got!.closeTs).toBe(T0 + 100);
  });

  it('maps the event and its markets in the read order, prices in $0.0001 units, an empty side as null, and carries the skipped markets', async () => {
    const e = event(
      `${SERIES}-M`,
      [
        { k: 'B', bid: '0.1200', ask: '0.1500', strike: { type: 'between', floor: 60, cap: 62.5 } },
        { k: 'A', bid: '0.0000', ask: '1.0000', status: 'initialized', strike: { type: 'less', cap: 60 } },
      ],
      { skipUnreadable: true },
    );
    expect(e.skipped).toBe(1);
    const { client } = listClient({ unopened: [e] });
    const {
      events: [got],
    } = await createLadderReads(client).nextEvents(SERIES, null, null, 3, live());
    expect(got).toEqual({
      eventTicker: `${SERIES}-M`,
      title: `Title of ${SERIES}-M`,
      subTitle: 'On a day',
      listed: 'unopened',
      closeTs: T0,
      markets: [
        { ticker: `${SERIES}-M-B`, label: 'Outcome B', status: 'active', yesBid: 1200, yesAsk: 1500, strikeLo: 60, strikeHi: 62.5 },
        { ticker: `${SERIES}-M-A`, label: 'Outcome A', status: 'initialized', yesBid: null, yesAsk: null, strikeLo: null, strikeHi: 60 },
      ],
      skipped: 1,
    });
  });

  it.each([
    { name: 'a $0 bid and a $1 ask', bid: '0.0000', ask: '1.0000', want: [null, null] },
    { name: 'a $0 ask (no ask), with a real bid', bid: '0.2000', ask: '0.0000', want: [2000, null] },
    { name: 'a real ask with a $0 bid', bid: '0.0000', ask: '0.0300', want: [null, 300] },
    { name: 'a $1 ask with a real bid', bid: '0.9500', ask: '1.0000', want: [9500, null] },
    { name: 'a bid of $1, which is a price', bid: '1.0000', ask: '1.0000', want: [10000, null] },
    { name: 'the lowest bid and the highest ask Kalshi lists', bid: '0.0100', ask: '0.9900', want: [100, 9900] },
  ])('reads $name as $want', async ({ bid, ask, want }) => {
    const { client } = listClient({ open: [event(`${SERIES}-M`, [{ k: 'A', bid, ask }])] });
    const {
      events: [got],
    } = await createLadderReads(client).nextEvents(SERIES, null, null, 3, live());
    expect([got!.markets[0]!.yesBid, got!.markets[0]!.yesAsk]).toEqual(want);
  });

  it('gives a market with no readable bounds no strikes, never an open tail', async () => {
    const { client } = listClient({ open: [event(`${SERIES}-M`, [{ k: 'A', strike: { type: 'between', floor: 5 } }])] }); // a between without a cap
    const {
      events: [got],
    } = await createLadderReads(client).nextEvents(SERIES, null, null, 3, live());
    expect([got!.markets[0]!.strikeLo, got!.markets[0]!.strikeHi]).toEqual([null, null]);
  });

  it('sums the whole events the two reads could not read, and is 0 when all of it read', async () => {
    const { client } = listClient({ unopened: [E('U', T0 + 2)], open: [E('O', T0 + 1)] }, { unopened: 2, open: 1 });
    expect((await createLadderReads(client).nextEvents(SERIES, null, null, 3, live())).skipped).toBe(3);
    const whole = listClient({ open: [E('O', T0)] });
    expect((await createLadderReads(whole.client).nextEvents(SERIES, null, null, 3, live())).skipped).toBe(0);
  });

  it('does not count unreadable markets as events: an event both reads list, with an unreadable market, counts 0', async () => {
    const both = event(`${SERIES}-X`, [{ k: 'A' }], { skipUnreadable: true });
    expect(both.skipped).toBe(1);
    const { client } = listClient({ unopened: [both], open: [both] });
    const read = await createLadderReads(client).nextEvents(SERIES, null, null, 3, live());
    expect(read.skipped).toBe(0);
    expect(read.events.map((e) => [e.eventTicker, e.skipped])).toEqual([[`${SERIES}-X`, 1]]);
  });

  it('counts an unreadable whole event as 1, next to events whose markets were unreadable', async () => {
    const part = event(`${SERIES}-P`, [{ k: 'A' }], { skipUnreadable: true });
    const { client } = listClient({ unopened: [part], open: [E('O', T0)] }, { unopened: 1, open: 0 });
    expect((await createLadderReads(client).nextEvents(SERIES, null, null, 3, live())).skipped).toBe(1);
  });

  it('takes the unreadable markets of every event of a read out of its count, not only the first', async () => {
    const a = event(`${SERIES}-A`, [{ k: 'A' }], { skipUnreadable: true });
    const b = event(`${SERIES}-B`, [{ k: 'A' }], { skipUnreadable: true });
    const { client } = listClient({ open: [a, b] }, { unopened: 0, open: 1 });
    expect((await createLadderReads(client).nextEvents(SERIES, null, null, 3, live())).skipped).toBe(1);
  });

  it('never counts fewer than 0 whole events for a read, whatever its count and its events say', async () => {
    const part = event(`${SERIES}-P`, [{ k: 'A' }], { skipUnreadable: true });
    const client: LadderClient = {
      eventsWithMarkets: async (q) => (q.status === 'open' ? { events: [part], skipped: 0 } : { events: [], skipped: 2 }),
      eventCandles: async () => {
        throw new Error('not used');
      },
    };
    expect((await createLadderReads(client).nextEvents(SERIES, null, null, 3, live())).skipped).toBe(2);
  });

  it("does not count the event in view's unreadable markets", async () => {
    const view = event(`${SERIES}-V`, [{ k: 'A' }], { skipUnreadable: true });
    const { client } = listClient({ open: [view, E('N', T0 + 100)] });
    const read = await createLadderReads(client).nextEvents(SERIES, `${SERIES}-V`, null, 3, live());
    expect(read.events.map((e) => e.eventTicker)).toEqual([`${SERIES}-N`]);
    expect(read.skipped).toBe(0);
  });

  it('gives null for a title Kalshi left empty', async () => {
    const { client } = listClient({ open: [event(`${SERIES}-M`, [{ k: 'A' }], { title: '' })] });
    const {
      events: [got],
    } = await createLadderReads(client).nextEvents(SERIES, null, null, 3, live());
    expect(got!.title).toBeNull();
  });

  it('answers an empty list when the series has no other event', async () => {
    const { client } = listClient({ open: [E('O', T0)] });
    expect(await createLadderReads(client).nextEvents(SERIES, `${SERIES}-O`, null, 3, live())).toEqual({ events: [], skipped: 0 });
  });

  it.each(['unopened', 'open'] as const)('fails the request when the %s read fails', async (which) => {
    const { client } = listClient({ unopened: [E('U', T0)], open: [E('O', T0)], [which]: new Error('boom') });
    await expect(createLadderReads(client).nextEvents(SERIES, null, null, 3, live())).rejects.toThrow('boom');
  });

  it('hands its signal to both list reads, so that the client can cut them short', async () => {
    const ac = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const client: LadderClient = {
      eventsWithMarkets: async (_q, _p, signal) => {
        seen.push(signal);
        return { events: [], skipped: 0 };
      },
      eventCandles: async () => {
        throw new Error('not used');
      },
    };
    await createLadderReads(client, Priority.Interactive).nextEvents(SERIES, null, null, 3, ac.signal);
    expect(seen).toEqual([ac.signal, ac.signal]);
  });

  it('stops when the signal has fired, before and after the reads', async () => {
    const before = new AbortController();
    before.abort();
    const { client, calls } = listClient({ open: [E('O', T0)] });
    await expect(createLadderReads(client).nextEvents(SERIES, null, null, 3, before.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(0);
    const during = new AbortController();
    const slow: LadderClient = {
      eventsWithMarkets: async () => {
        during.abort();
        return { events: [E('O', T0)], skipped: 0 };
      },
      eventCandles: client.eventCandles,
    };
    await expect(createLadderReads(slow).nextEvents(SERIES, null, null, 3, during.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

// ---- the history ----------------------------------------------------------------------------------------------------------

const bar = (endTs: number, bid: number | null, ask: number | null): LadderCandleBar => ({ endTs, yesBidClose: bid, yesAskClose: ask });

interface CandleCall {
  seriesTicker: string;
  eventTicker: string;
  periodMinutes: number;
  startTs: number;
  endTs: number;
  priority?: Priority;
}

/** A client whose candles come from `answer`, which gets each call (and its number, from 0). */
function candleClient(answer: (call: CandleCall, n: number) => ReturnType<LadderClient['eventCandles']> | Awaited<ReturnType<LadderClient['eventCandles']>>) {
  const calls: CandleCall[] = [];
  const client: LadderClient = {
    eventsWithMarkets: async () => {
      throw new Error('not used');
    },
    eventCandles: async (seriesTicker, eventTicker, q, priority) => {
      const call = { seriesTicker, eventTicker, ...q, priority };
      calls.push(call);
      return answer(call, calls.length - 1);
    },
  };
  return { client, calls };
}

const EV = `${SERIES}-26NOV12`;
const historyRead = (client: LadderClient, period: 1 | 60, from: number, to: number, signal = live()) =>
  createLadderReads(client, Priority.Interactive).eventHistory(SERIES, EV, period, from, to, signal);
/** Just the markets' lines; the tests of `incomplete` use `historyRead`. */
const history = async (client: LadderClient, period: 1 | 60, from: number, to: number, signal = live()) => (await historyRead(client, period, from, to, signal)).markets;

describe('eventHistory', () => {
  it('asks for the range once, in the period given', async () => {
    const { client, calls } = candleClient(() => ({ markets: [], adjustedEndTs: null }));
    await history(client, 60, T0, T0 + 4 * 3600);
    expect(calls).toEqual([{ seriesTicker: SERIES, eventTicker: EV, periodMinutes: 60, startTs: T0 + 1, endTs: T0 + 4 * 3600, priority: Priority.Interactive }]);
  });

  it('gives one point per slot, each stamped with its end, and the mid of the bar that ends in it', async () => {
    const { client } = candleClient(() => ({
      markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 3600, 4000, 4600), bar(T0 + 7200, 5000, 5200), bar(T0 + 10_800, 6000, 6400)] }],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 60, T0, T0 + 3 * 3600);
    expect(m).toEqual({
      ticker: `${EV}-A`,
      points: [
        { ts: T0 + 3600, mid: 0.43 },
        { ts: T0 + 7200, mid: 0.51 },
        { ts: T0 + 10_800, mid: 0.62 },
      ],
    });
  });

  it('is null before the first bar with a mid, then carries the last mid forward through a gap', async () => {
    const { client } = candleClient(() => ({
      // The first two bars have both sides empty: a $0 bid and no ask, then no bid and a $1 ask.
      markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 60, 0, null), bar(T0 + 120, null, 10_000), bar(T0 + 180, 3000, 3200), bar(T0 + 360, 4000, 4200)] }],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, T0, T0 + 7 * 60);
    expect(m!.points.map((p) => p.mid)).toEqual([null, null, 0.31, 0.31, 0.31, 0.41, 0.41]);
    expect(m!.points.map((p) => p.ts)).toEqual([60, 120, 180, 240, 300, 360, 420].map((s) => T0 + s));
  });

  it('takes a mid only from a bar with both sides, whatever form Kalshi gives an empty side', async () => {
    const { client } = candleClient(() => ({
      markets: [
        {
          ticker: `${EV}-A`,
          bars: [
            bar(T0 + 60, 2000, 3000), // both sides: (2000 + 3000) / 2
            bar(T0 + 120, 4000, 10_000), // a $1 ask is empty: no mid, carries 0.25
            bar(T0 + 180, 0, 2000), // a $0 bid is empty: carries 0.25
            bar(T0 + 240, 6000, 0), // a $0 ask is empty: carries 0.25
            bar(T0 + 300, 5000, 5200),
          ],
        },
      ],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, T0, T0 + 300);
    expect(m!.points.map((p) => p.mid)).toEqual([0.25, 0.25, 0.25, 0.25, 0.51]);
  });

  it('draws no mid from a bid-only bar (1c bid, no ask), and null while it is the first bar', async () => {
    const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 60, 100, null), bar(T0 + 120, 4000, null)] }], adjustedEndTs: null }));
    const [m] = await history(client, 1, T0, T0 + 120);
    expect(m!.points.map((p) => p.mid)).toEqual([null, null]);
  });

  it('draws no mid from an ask-only bar, and null while it is the first bar', async () => {
    const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 60, null, 9900), bar(T0 + 120, null, 3000)] }], adjustedEndTs: null }));
    const [m] = await history(client, 1, T0, T0 + 120);
    expect(m!.points.map((p) => p.mid)).toEqual([null, null]);
  });

  it('gives a one-sided bar a mid only when its side pins the price: a lone bid of 90% or more, a lone ask of 10% or less', async () => {
    const { client } = candleClient(() => ({
      markets: [
        { ticker: `${EV}-A`, bars: [bar(T0 + 60, 9800, null), bar(T0 + 120, 9000, null), bar(T0 + 180, 8999, null)] },
        { ticker: `${EV}-B`, bars: [bar(T0 + 60, null, 200), bar(T0 + 120, null, 1000), bar(T0 + 180, null, 1001)] },
      ],
      adjustedEndTs: null,
    }));
    const [a, b] = await history(client, 1, T0, T0 + 180);
    // A lone 89.99% bid gives none, so the 95% before it is carried; a lone 10.01% ask likewise.
    expect(a!.points.map((p) => p.mid)).toEqual([0.99, 0.95, 0.95]);
    expect(b!.points.map((p) => p.mid)).toEqual([0.01, 0.05, 0.05]);
  });

  it('carries the last two-sided mid forward over one-sided bars', async () => {
    const { client } = candleClient(() => ({
      markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 60, 4000, 4200), bar(T0 + 120, 100, null), bar(T0 + 180, null, 9900), bar(T0 + 240, 6000, 6200)] }],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, T0, T0 + 240);
    expect(m!.points.map((p) => p.mid)).toEqual([0.41, 0.41, 0.41, 0.61]);
  });

  it('carries the last mid over a bar with both sides empty, or a crossed one, rather than breaking the line', async () => {
    const { client } = candleClient(() => ({
      markets: [
        {
          ticker: `${EV}-A`,
          bars: [
            bar(T0 + 60, 2000, 2200),
            bar(T0 + 120, 0, 10_000), // Kalshi's empty-book placeholders
            bar(T0 + 180, null, null),
            bar(T0 + 240, 0, 0), // a $0 bid and a $0 ask: both empty
            bar(T0 + 300, 5000, 4000), // crossed
          ],
        },
      ],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, T0, T0 + 300);
    expect(m!.points.map((p) => p.mid)).toEqual([0.21, 0.21, 0.21, 0.21, 0.21]);
  });

  it('is null in a slot whose only bar has no mid, before any other', async () => {
    const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 60, 0, 10_000)] }], adjustedEndTs: null }));
    const [m] = await history(client, 1, T0, T0 + 60);
    expect(m!.points.map((p) => p.mid)).toEqual([null]);
  });

  it('ignores bars outside the range: at or before the start, and after the last slot', async () => {
    const { client } = candleClient(() => ({
      markets: [{ ticker: `${EV}-A`, bars: [bar(T0 - 60, 1000, 1200), bar(T0, 9000, 9200), bar(T0 + 120, 5000, 5200), bar(T0 + 180, 7000, 7200)] }],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, T0, T0 + 120);
    expect(m!.points).toEqual([
      { ts: T0 + 60, mid: null },
      { ts: T0 + 120, mid: 0.51 },
    ]);
  });

  it('puts a bar in the slot it ends in when the range is off the period grid, the latest bar winning', async () => {
    const from = T0 + 30; // slots end at T0 + 90, T0 + 150
    const { client } = candleClient(() => ({
      markets: [{ ticker: `${EV}-A`, bars: [bar(T0 + 120, 5000, 5200), bar(T0 + 90, 2000, 2200), bar(T0 + 60, 1000, 1200)] }],
      adjustedEndTs: null,
    }));
    const [m] = await history(client, 1, from, T0 + 150);
    expect(m!.points).toEqual([
      { ts: T0 + 90, mid: 0.21 }, // the bars ending at T0 + 60 and T0 + 90 are both in the first slot
      { ts: T0 + 150, mid: 0.51 },
    ]);
  });

  it('counts a range that ends inside a slot as a whole slot', async () => {
    const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [] }], adjustedEndTs: null }));
    const [m] = await history(client, 60, T0, T0 + 3600 + 1);
    expect(m!.points.map((p) => p.ts)).toEqual([T0 + 3600, T0 + 7200]);
  });

  it('answers each market Kalshi returned, in its order', async () => {
    const { client } = candleClient(() => ({
      markets: [
        { ticker: `${EV}-B`, bars: [bar(T0 + 60, 1000, 1000)] },
        { ticker: `${EV}-A`, bars: [] },
      ],
      adjustedEndTs: null,
    }));
    const got = await history(client, 1, T0, T0 + 60);
    expect(got).toEqual([
      { ticker: `${EV}-B`, points: [{ ts: T0 + 60, mid: 0.1 }] },
      { ticker: `${EV}-A`, points: [{ ts: T0 + 60, mid: null }] },
    ]);
  });

  describe("Kalshi's cap of 5,000 periods times markets", () => {
    const SLOTS = 1440; // a day of 1-minute slots
    const MARKETS = 8; // 8 * 1440 is over the cap; 8 * 624 = 4,992 is under it

    it('asks again for just the newest slots when the answer is cut short, and returns those', async () => {
      const tickers = Array.from({ length: MARKETS }, (_, i) => `${EV}-M${i}`);
      const { client, calls } = candleClient((call, n) => {
        if (n === 0) return { markets: tickers.map((ticker) => ({ ticker, bars: [bar(T0 + 60, 1000, 1200)] })), adjustedEndTs: T0 + 624 * 60 }; // the oldest part only
        return { markets: tickers.map((ticker) => ({ ticker, bars: [bar(call.endTs, 6000, 6200)] })), adjustedEndTs: null };
      });
      const got = await history(client, 1, T0, T0 + SLOTS * 60);
      const fit = Math.floor(EVENT_CANDLE_CAP / MARKETS) - 1; // 624
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({ startTs: T0 + 1, endTs: T0 + SLOTS * 60 });
      // The second asks for the last `fit` slots: from the end of the slot before them (inclusive of nothing older), to the very end.
      expect(calls[1]).toMatchObject({ startTs: T0 + (SLOTS - fit) * 60 + 1, endTs: T0 + SLOTS * 60 });
      expect(((calls[1]!.endTs - calls[1]!.startTs + 1) / 60) * MARKETS).toBeLessThanOrEqual(EVENT_CANDLE_CAP);
      expect(got).toHaveLength(MARKETS);
      for (const m of got) {
        expect(m.points).toHaveLength(fit);
        expect(m.points[0]!.ts).toBe(T0 + (SLOTS - fit + 1) * 60);
        expect(m.points.at(-1)).toEqual({ ts: T0 + SLOTS * 60, mid: 0.61 });
        // The first answer's bars are not used: the first slot of the newest part has no value yet.
        expect(m.points[0]!.mid).toBeNull();
      }
    });

    it('asks again the same way for 60-minute periods, with the slot size in hours', async () => {
      const HOURS = 1000; // 8 markets * 1000 hours is over the cap; 8 * 624 = 4,992 is under it
      const tickers = Array.from({ length: MARKETS }, (_, i) => `${EV}-M${i}`);
      const { client, calls } = candleClient((call, n) => {
        if (n === 0) return { markets: tickers.map((ticker) => ({ ticker, bars: [] })), adjustedEndTs: T0 + 624 * 3600 };
        return { markets: tickers.map((ticker) => ({ ticker, bars: [bar(call.endTs, 6000, 6200)] })), adjustedEndTs: null };
      });
      const got = await history(client, 60, T0, T0 + HOURS * 3600);
      const fit = Math.floor(EVENT_CANDLE_CAP / MARKETS) - 1; // 624
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ periodMinutes: 60, startTs: T0 + (HOURS - fit) * 3600 + 1, endTs: T0 + HOURS * 3600 });
      for (const m of got) {
        expect(m.points).toHaveLength(fit);
        expect(m.points[0]!.ts).toBe(T0 + (HOURS - fit + 1) * 3600);
        expect(m.points.at(-1)).toEqual({ ts: T0 + HOURS * 3600, mid: 0.61 });
      }
    });

    it('asks only twice when the second answer is cut short as well, and says the history is incomplete', async () => {
      const tickers = Array.from({ length: MARKETS }, (_, i) => `${EV}-M${i}`);
      const { client, calls } = candleClient((call, n) => ({
        markets: tickers.map((ticker) => ({ ticker, bars: [bar(call.startTs + 59, 6000, 6200)] })),
        adjustedEndTs: n === 0 ? T0 + 624 * 60 : call.startTs + 300 * 60, // the second still stops well before the end
      }));
      const { markets, incomplete } = await historyRead(client, 1, T0, T0 + SLOTS * 60);
      expect(calls).toHaveLength(2);
      expect(incomplete).toBe(true);
      expect(markets).toHaveLength(MARKETS);
      expect(markets[0]!.points).toHaveLength(Math.floor(EVENT_CANDLE_CAP / MARKETS) - 1);
    });

    it('does not ask again when the answer covers the whole range', async () => {
      // 8 markets, so that a second request would have been made if the answer's end, equal to the range's, were taken for a cut
      const markets = Array.from({ length: MARKETS }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] }));
      const { client, calls } = candleClient(() => ({ markets, adjustedEndTs: T0 + SLOTS * 60 }));
      const got = await history(client, 1, T0, T0 + SLOTS * 60);
      expect(calls).toHaveLength(1);
      expect(got[0]!.points).toHaveLength(SLOTS);
      expect((await historyRead(candleClient(() => ({ markets, adjustedEndTs: T0 + SLOTS * 60 })).client, 1, T0, T0 + SLOTS * 60)).incomplete).toBe(false);
    });

    it('does not ask again when the answer has no adjusted end, even with many markets', async () => {
      const markets = Array.from({ length: MARKETS }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] }));
      const { client, calls } = candleClient(() => ({ markets, adjustedEndTs: null }));
      const got = await history(client, 1, T0, T0 + SLOTS * 60);
      expect(calls).toHaveLength(1);
      expect(got[0]!.points).toHaveLength(SLOTS);
    });

    it('does not ask again when the answer names no market, or the whole range would fit the cap anyway', async () => {
      const { client, calls } = candleClient(() => ({ markets: [], adjustedEndTs: T0 + 60 }));
      await history(client, 1, T0, T0 + SLOTS * 60);
      expect(calls).toHaveLength(1);
      const one = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [] }], adjustedEndTs: T0 + 60 }));
      const got = await history(one.client, 1, T0, T0 + 600);
      expect(one.calls).toHaveLength(1); // 1 market * 10 slots is far under the cap, so a cut is not the cap's doing: the answer is used
      expect(got[0]!.points).toHaveLength(10);
    });

    it('fails when the second read fails', async () => {
      const { client } = candleClient((_call, n) => {
        if (n === 0) return { markets: Array.from({ length: MARKETS }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] })), adjustedEndTs: T0 + 60 };
        throw new Error('second failed');
      });
      await expect(history(client, 1, T0, T0 + SLOTS * 60)).rejects.toThrow('second failed');
    });
  });

  describe('incomplete', () => {
    const cut = (n: number) => ({ markets: Array.from({ length: 8 }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] })), adjustedEndTs: n });
    it('is false when Kalshi marked nothing and the answer reaches the end', async () => {
      const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [] }], adjustedEndTs: null, incomplete: false }));
      expect((await historyRead(client, 1, T0, T0 + 600)).incomplete).toBe(false);
    });

    it("is true when Kalshi's answer says a bar could not be read", async () => {
      const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [] }], adjustedEndTs: null, incomplete: true }));
      expect((await historyRead(client, 1, T0, T0 + 600)).incomplete).toBe(true);
    });

    it('is true when only the first of two reads was marked, the second being whole', async () => {
      const { client } = candleClient((_call, n) => (n === 0 ? { ...cut(T0 + 60), incomplete: true } : { ...cut(T0 + 1440 * 60), incomplete: false }));
      const read = await historyRead(client, 1, T0, T0 + 1440 * 60);
      expect(read.incomplete).toBe(true);
    });

    it('is true when only the second of two reads was marked', async () => {
      const { client } = candleClient((_call, n) => (n === 0 ? { ...cut(T0 + 60), incomplete: false } : { ...cut(T0 + 1440 * 60), incomplete: true }));
      const read = await historyRead(client, 1, T0, T0 + 1440 * 60);
      expect(read.incomplete).toBe(true);
    });

    it('is false after a second read that is whole, though the first was cut (the cap is handled, not a hole)', async () => {
      const { client, calls } = candleClient((_call, n) => (n === 0 ? cut(T0 + 60) : cut(T0 + 1440 * 60)));
      expect((await historyRead(client, 1, T0, T0 + 1440 * 60)).incomplete).toBe(false);
      expect(calls).toHaveLength(2);
    });

    it('is true when the answer is cut short but cannot be asked about again (no market named)', async () => {
      const { client } = candleClient(() => ({ markets: [], adjustedEndTs: T0 + 60 }));
      expect((await historyRead(client, 1, T0, T0 + 1440 * 60)).incomplete).toBe(true);
    });
  });

  it.each([
    { name: 'an empty range', from: T0, to: T0 },
    { name: 'a reversed range', from: T0 + 60, to: T0 },
    { name: 'more than 5,000 slots', from: T0, to: T0 + 5001 * 60 },
    { name: 'a fraction of a second', from: T0 + 0.5, to: T0 + 120 },
  ])('refuses $name', async ({ from, to }) => {
    const { client, calls } = candleClient(() => ({ markets: [], adjustedEndTs: null }));
    await expect(history(client, 1, from, to)).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });

  it('accepts exactly 5,000 slots', async () => {
    const { client } = candleClient(() => ({ markets: [{ ticker: `${EV}-A`, bars: [] }], adjustedEndTs: null }));
    const [m] = await history(client, 1, T0, T0 + 5000 * 60);
    expect(m!.points).toHaveLength(5000);
  });

  it('stops when the signal has fired, before the read and after it', async () => {
    const before = new AbortController();
    before.abort();
    const { client, calls } = candleClient(() => ({ markets: [], adjustedEndTs: null }));
    await expect(history(client, 1, T0, T0 + 60, before.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(0);
    const during = new AbortController();
    const slow = candleClient(() => {
      during.abort();
      return { markets: [], adjustedEndTs: null };
    });
    await expect(history(slow.client, 1, T0, T0 + 60, during.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it("hands its signal to each call to the client, the second read of a cut-short answer's included", async () => {
    const ac = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const client: LadderClient = {
      eventsWithMarkets: async () => {
        throw new Error('not used');
      },
      eventCandles: async (_s, _e, _q, _p, signal) => {
        seen.push(signal);
        return { markets: Array.from({ length: 8 }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] })), adjustedEndTs: seen.length === 1 ? T0 + 60 : null };
      },
    };
    await history(client, 1, T0, T0 + 1440 * 60, ac.signal);
    expect(seen).toEqual([ac.signal, ac.signal]);
  });

  it('stops between the two reads of a cut-short answer', async () => {
    const ac = new AbortController();
    const { client, calls } = candleClient(() => {
      ac.abort();
      return { markets: Array.from({ length: 8 }, (_, i) => ({ ticker: `${EV}-M${i}`, bars: [] })), adjustedEndTs: T0 + 60 };
    });
    await expect(history(client, 1, T0, T0 + 1440 * 60, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(1);
  });
});
