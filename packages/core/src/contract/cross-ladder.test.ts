import { FakeCore, historyMarket, nextEvent } from '@improvedbroccoli/fake-core/core';
import { ladderMid, type CoreToUi } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { DataChannel, type DataChannelOptions } from '../data-channel';
import { dropped, failures, idle, NOW, reply, sent, services, useChannelFixture } from '../data-channel-test-support';
import { createLadderReads, type LadderCandleBar, type LadderClient } from '../events/ladder-reads';
import { syntheticEvent, syntheticMarket } from '../kalshi/fixtures';
import { KalshiHttpError } from '../kalshi/client';
import { parseEventWithMarkets } from '../kalshi/parse';
import type { EventWithMarkets } from '../kalshi/types';
import { shapeDifference } from './shape';

// The cross-check of the event ladder's two reads (KaDesk's decision 62 point 4): `next-events` and `event-history`. The real `DataChannel` with the
// real `createLadderReads` over a stand-in Kalshi client (what the events list and the event candlesticks return, parsed as the real client
// parses them), beside the fake core (packages/fake-core, `FakeLadder`) given the same data. Both are sent the same window messages;
// each pair of replies must have the same shape (shape.ts) and the same values: the events' tickers in order, their fields, the points.
// Synthetic data only.

useChannelFixture();

const SERIES = 'KXSYNLADDER';
const T0 = 1_800_000_000; // on the hour
const HOUR = 3600;

const iso = (ts: number): string => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');

interface Spec {
  /** The event's ticker suffix. */
  t: string;
  closeTs: number | null;
  listed: 'unopened' | 'open';
  bid?: string;
  ask?: string;
}

/** The Kalshi side of one event: two markets, as the events list returns them. */
function kalshiEvent(s: Spec): EventWithMarkets {
  const ticker = `${SERIES}-${s.t}`;
  return parseEventWithMarkets({
    event: syntheticEvent({ event_ticker: ticker, series_ticker: SERIES, title: `Title of ${ticker}`, sub_title: 'On a day' }),
    markets: ['A', 'B'].map((k) =>
      syntheticMarket({
        ticker: `${ticker}-${k}`,
        event_ticker: ticker,
        yes_sub_title: `Outcome ${k}`,
        status: 'active',
        yes_bid_dollars: s.bid ?? '0.4000',
        yes_ask_dollars: s.ask ?? '0.4600',
        ...(s.closeTs === null ? { close_time: null } : { close_time: iso(s.closeTs) }),
        strike_type: 'between',
        floor_strike: k === 'A' ? 10 : 20,
        cap_strike: k === 'A' ? 20 : 30,
      }),
    ),
  });
}

/** The same event for the fake core, written out by hand (not read back from the real core's answer). */
function fakeEvent(s: Spec) {
  const ticker = `${SERIES}-${s.t}`;
  // The real core reads Kalshi's empty-side placeholders (a $0 bid, a $1 ask) as empty, so the fake's spec says null for them.
  const bidRaw = Math.round(Number(s.bid ?? '0.4000') * 10_000);
  const askRaw = Math.round(Number(s.ask ?? '0.4600') * 10_000);
  const bid = bidRaw === 0 ? null : bidRaw;
  const ask = askRaw === 10_000 ? null : askRaw;
  return nextEvent({
    eventTicker: ticker,
    title: `Title of ${ticker}`,
    subTitle: 'On a day',
    listed: s.listed,
    closeTs: s.closeTs,
    markets: [
      { ticker: `${ticker}-A`, label: 'Outcome A', status: 'active', yesBid: bid, yesAsk: ask, strikeLo: 10, strikeHi: 20 },
      { ticker: `${ticker}-B`, label: 'Outcome B', status: 'active', yesBid: bid, yesAsk: ask, strikeLo: 20, strikeHi: 30 },
    ],
  });
}

interface Rig {
  channel: DataChannel;
  fake: { core: FakeCore; out: CoreToUi[] };
  /** The lists the stand-in Kalshi returns, and what it throws. */
  kalshi: { events: Spec[]; bars: Record<string, LadderCandleBar[]>; fail: Error | null; calls: Array<{ status: string; minCloseTs?: number }> };
  /** The same message to both cores, and the real core's reply and the fake core's. */
  both(message: { id: number } & Record<string, unknown>): Promise<{ real: CoreToUi; fake: CoreToUi }>;
}

function rig(): Rig {
  const kalshi: Rig['kalshi'] = { events: [], bars: {}, fail: null, calls: [] };
  const client: LadderClient = {
    eventsWithMarkets: async (q) => {
      kalshi.calls.push({ status: q.status, ...(q.minCloseTs === undefined ? {} : { minCloseTs: q.minCloseTs }) });
      if (kalshi.fail) throw kalshi.fail;
      // Kalshi's filters: the list's status, and (when asked) a market closing after `min_close_ts`.
      const listed = kalshi.events.filter((s) => s.listed === q.status && (q.minCloseTs === undefined || (s.closeTs !== null && s.closeTs > q.minCloseTs)));
      return { events: listed.map(kalshiEvent), skipped: 0 };
    },
    eventCandles: async (_series, eventTicker) => {
      if (kalshi.fail) throw kalshi.fail;
      const markets = Object.entries(kalshi.bars)
        .filter(([ticker]) => ticker.startsWith(`${eventTicker}-`))
        .map(([ticker, bars]) => ({ ticker, bars }));
      return { markets, adjustedEndTs: null };
    },
  };
  const options: DataChannelOptions = {
    send: (m) => sent.push(m),
    services: () => services,
    ladder: createLadderReads(client),
    onDrop: (r) => dropped.push(r),
    onFailure: (f) => failures.push(f),
  };
  const channel = new DataChannel(options);
  const out: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => out.push(m), now: () => NOW * 1000 });
  return {
    channel,
    fake: { core, out },
    kalshi,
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

const EVENTS: Spec[] = [
  { t: 'LATE', closeTs: T0 + 3 * HOUR, listed: 'unopened' },
  { t: 'VIEW', closeTs: T0 + HOUR, listed: 'open' },
  { t: 'NOCLOSE', closeTs: null, listed: 'unopened', bid: '0.0000', ask: '1.0000' },
  { t: 'SOON', closeTs: T0 + 2 * HOUR, listed: 'open', bid: '0.1000', ask: '0.1200' },
  { t: 'TIE', closeTs: T0 + 2 * HOUR, listed: 'unopened' },
];

function setUp(r: Rig): void {
  r.kalshi.events = EVENTS;
  r.fake.core.ladder.setNextEvents(SERIES, EVENTS.map(fakeEvent));
}

const next = (over: Record<string, unknown> = {}) => ({ type: 'next-events', id: 1, seriesTicker: SERIES, excludeEventTicker: null, afterTs: null, limit: 3, ...over });

describe('next-events, real core against the fake core', () => {
  it('the events, earliest close first with a null close last and ties by ticker: alike in shape and in every value', async () => {
    const r = rig();
    setUp(r);
    const { real, fake } = await r.both(next({ limit: 3 }));
    expectSameShape('next-events', real, fake);
    expect(real).toMatchObject({ type: 'next-events-result', id: 1, seriesTicker: SERIES, skipped: 0 });
    // The order, by the rule: the earliest close, then a tie by ticker, the null close last.
    expect((real as { events: Array<{ eventTicker: string }> }).events.map((e) => e.eventTicker)).toEqual([`${SERIES}-VIEW`, `${SERIES}-SOON`, `${SERIES}-TIE`]);
    expect(fake).toEqual(real);
    await idle(r.channel);
  });

  it('the limit, the event in view left out, and a null close last, alike', async () => {
    const r = rig();
    setUp(r);
    for (const [id, over] of [
      [2, { limit: 1 }],
      [3, { excludeEventTicker: `${SERIES}-VIEW`, limit: 3 }],
      [4, { limit: 3, excludeEventTicker: `${SERIES}-VIEW`, afterTs: T0 + 2 * HOUR }],
      [5, { limit: 3, afterTs: 0, excludeEventTicker: `${SERIES}-SOON` }],
    ] as const) {
      const { real, fake } = await r.both(next({ id, ...over }));
      expectSameShape(`next-events ${id}`, real, fake);
      expect(fake, `next-events ${id}`).toEqual(real);
    }
    // With afterTs the stand-in Kalshi drops the event with no close (no market closes after it), as the fake does.
    const all = await r.both(next({ id: 6, limit: 3, afterTs: 0 }));
    expect(all.fake).toEqual(all.real);
    expect((all.real as { events: Array<{ eventTicker: string }> }).events.map((e) => e.eventTicker)).toEqual([`${SERIES}-VIEW`, `${SERIES}-SOON`, `${SERIES}-TIE`]);
    await idle(r.channel);
  });

  it('the null close comes last in both', async () => {
    const r = rig();
    r.kalshi.events = EVENTS.filter((e) => e.t === 'NOCLOSE' || e.t === 'LATE');
    r.fake.core.ladder.setNextEvents(SERIES, r.kalshi.events.map(fakeEvent));
    const { real, fake } = await r.both(next());
    expect((real as { events: Array<{ eventTicker: string }> }).events.map((e) => e.eventTicker)).toEqual([`${SERIES}-LATE`, `${SERIES}-NOCLOSE`]);
    expect(fake).toEqual(real);
    await idle(r.channel);
  });

  it('a series Kalshi lists nothing for: no events, skipped 0, the same reply', async () => {
    const r = rig();
    const { real, fake } = await r.both(next());
    expectSameShape('next-events (none)', real, fake);
    expect(real).toEqual({ type: 'next-events-result', id: 1, seriesTicker: SERIES, events: [], skipped: 0 });
    expect(fake).toEqual(real);
    await idle(r.channel);
  });
});

const hist = (over: Record<string, unknown> = {}) => ({ type: 'event-history', id: 10, seriesTicker: SERIES, eventTicker: `${SERIES}-VIEW`, periodMinutes: 60, fromTs: T0, toTs: T0 + 5 * HOUR, ...over });

/** The mid the fake's bar carries: the protocol's rule over the bar's quotes, as a 0 to 1 number (the real core's `midOf`, with the placeholders already out of these test sides). */
const fakeMid = (bid: number | null, ask: number | null): number | null => {
  const mid = ladderMid(bid, ask);
  return mid === null ? null : mid / 10_000;
};

/** A bar as Kalshi's candlesticks give it (closing quotes in $0.0001 units), and the fake core's bar for it: the mid the real core draws, or null. */
function bars(rows: Array<{ endTs: number; bid: number | null; ask: number | null }>): { kalshi: LadderCandleBar[]; fake: Array<{ ts: number; mid: number | null }> } {
  return {
    kalshi: rows.map((b) => ({ endTs: b.endTs, yesBidClose: b.bid, yesAskClose: b.ask })),
    fake: rows.map((b) => ({ ts: b.endTs, mid: fakeMid(b.bid, b.ask) })),
  };
}

describe('event-history, real core against the fake core', () => {
  it('the slot grid, a mid per slot, the last mid carried forward and null before the first: alike in shape and in every value', async () => {
    const r = rig();
    const A = `${SERIES}-VIEW-A`;
    const B = `${SERIES}-VIEW-B`;
    const C = `${SERIES}-VIEW-C`;
    const a = bars([
      { endTs: T0 + HOUR, bid: 4000, ask: 4600 }, // slot 0
      { endTs: T0 + HOUR + 1, bid: 4100, ask: 4500 }, // slot 1, earlier than the next
      { endTs: T0 + 2 * HOUR, bid: 4200, ask: 4800 }, // slot 1, the latest wins
      // nothing for slot 2: carried
      { endTs: T0 + 4 * HOUR, bid: 5000, ask: null }, // one-sided: no mid, slot 3 carries
      { endTs: T0 + 5 * HOUR, bid: 6000, ask: 6400 }, // the last slot
      { endTs: T0 + 6 * HOUR, bid: 9000, ask: 9100 }, // after the range: ignored
      { endTs: T0, bid: 100, ask: 200 }, // at fromTs: ignored
    ]);
    const b = bars([
      { endTs: T0 + 3 * HOUR, bid: 7000, ask: 7200 }, // null before the first
      { endTs: T0 + 4 * HOUR, bid: 7400, ask: 7000 }, // crossed: no mid
    ]);
    const c = bars([
      { endTs: T0 + HOUR, bid: 9500, ask: null }, // a lone bid of 90% or more: halfway to $1, 0.975
      { endTs: T0 + 3 * HOUR, bid: null, ask: 500 }, // a lone ask of 10% or less: half of it, 0.025
    ]);
    r.kalshi.bars = { [A]: a.kalshi, [B]: b.kalshi, [C]: c.kalshi };
    r.fake.core.ladder.setHistory(`${SERIES}-VIEW`, 60, [historyMarket(A, a.fake), historyMarket(B, b.fake), historyMarket(C, c.fake)]);
    const { real, fake } = await r.both(hist());
    expectSameShape('event-history', real, fake);
    expect(real).toMatchObject({ type: 'event-history-result', id: 10, eventTicker: `${SERIES}-VIEW`, periodMinutes: 60, incomplete: false });
    const marketsOf = (m: CoreToUi) => (m as { markets: Array<{ ticker: string; points: Array<{ ts: number; mid: number | null }> }> }).markets;
    expect(marketsOf(real).map((m) => m.ticker)).toEqual([A, B, C]);
    expect(marketsOf(real)[0]!.points.map((p) => p.mid)).toEqual([0.43, 0.45, 0.45, 0.45, 0.62]);
    expect(marketsOf(real)[1]!.points.map((p) => p.mid)).toEqual([null, null, 0.71, 0.71, 0.71]);
    expect(marketsOf(real)[2]!.points.map((p) => p.mid)).toEqual([0.975, 0.975, 0.025, 0.025, 0.025]);
    expect(fake).toEqual(real);
    await idle(r.channel);
  });

  it('a one-minute period, and a range that is not a whole number of periods', async () => {
    const r = rig();
    const A = `${SERIES}-VIEW-A`;
    const a = bars([
      { endTs: T0 + 60, bid: 3000, ask: 3200 },
      { endTs: T0 + 150, bid: 3400, ask: 3600 },
    ]);
    r.kalshi.bars = { [A]: a.kalshi };
    r.fake.core.ladder.setHistory(`${SERIES}-VIEW`, 1, [historyMarket(A, a.fake)]);
    const { real, fake } = await r.both(hist({ id: 11, periodMinutes: 1, toTs: T0 + 200 }));
    expectSameShape('event-history (1 minute)', real, fake);
    expect((real as { markets: Array<{ points: unknown[] }> }).markets[0]!.points).toHaveLength(4);
    expect(fake).toEqual(real);
    await idle(r.channel);
  });

  it('an event Kalshi has no bars for: no markets, complete, the same reply', async () => {
    const r = rig();
    const { real, fake } = await r.both(hist({ id: 12 }));
    expectSameShape('event-history (none)', real, fake);
    expect(real).toEqual({ type: 'event-history-result', id: 12, eventTicker: `${SERIES}-VIEW`, periodMinutes: 60, markets: [], incomplete: false });
    expect(fake).toEqual(real);
    await idle(r.channel);
  });
});

describe('a refusal, real core against the fake core', () => {
  it('a Kalshi 404 on either read is `Kalshi has no such series or event` with the not-found code: the fake core\'s refusal has the same form', async () => {
    const r = rig();
    r.kalshi.fail = new KalshiHttpError(404, '/events', 'not found');
    r.fake.core.ladder.failNext = { message: 'Kalshi has no such series or event', code: 'not-found' };
    const first = await r.both(next({ id: 20 }));
    expect(first.real).toEqual({ type: 'error', id: 20, message: 'Kalshi has no such series or event', code: 'not-found' });
    expect(first.fake).toEqual(first.real);
    r.fake.core.ladder.failNext = { message: 'Kalshi has no such series or event', code: 'not-found' };
    const second = await r.both(hist({ id: 21 }));
    expect(second.real).toEqual({ type: 'error', id: 21, message: 'Kalshi has no such series or event', code: 'not-found' });
    expect(second.fake).toEqual(second.real);
    await idle(r.channel);
  });

  it('a refusal with no code (rate limited): the same form, no `code` key', async () => {
    const r = rig();
    r.kalshi.fail = new KalshiHttpError(429, '/events', 'slow down');
    r.fake.core.ladder.failNext = 'Kalshi is rate limiting requests; try again shortly';
    const { real, fake } = await r.both(next({ id: 22 }));
    expect(real).toEqual({ type: 'error', id: 22, message: 'Kalshi is rate limiting requests; try again shortly' });
    expect(fake).toEqual(real);
    await idle(r.channel);
  });

  it('a core with no ladder service refuses with `live data is not available`, the words the fake core\'s refusal can carry', async () => {
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, onDrop: (d) => dropped.push(d), onFailure: (f) => failures.push(f) });
    c.handle(next({ id: 23 }));
    expect(await reply(23)).toEqual({ type: 'error', id: 23, message: 'live data is not available' });
    await idle(c);
  });

  it('the fake core records the same request the real one was sent', async () => {
    const r = rig();
    setUp(r);
    const m = next({ id: 30, excludeEventTicker: `${SERIES}-VIEW`, afterTs: T0 });
    await r.both(m);
    expect(r.fake.core.received).toEqual([m]);
    expect(r.kalshi.calls.map((c) => c.minCloseTs)).toEqual([T0, T0]);
    await idle(r.channel);
  });
});
