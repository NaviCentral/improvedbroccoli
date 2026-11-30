import { FakeCore, historyMarket } from '@improvedbroccoli/fake-core/core';
import { ladderMid, type CoreToUi } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { DataChannel, type DataChannelOptions } from '../data-channel';
import { dropped, failures, idle, NOW, reply, sent, services, useChannelFixture } from '../data-channel-test-support';
import { createLadderReads, type LadderCandleBar, type LadderClient } from '../events/ladder-reads';
import { KalshiHttpError } from '../kalshi/client';
import { shapeDifference } from './shape';

// The cross-check of the event ladder's history read (KaDesk's decision 62 point 4): `event-history`. The real `DataChannel` with the real
// `createLadderReads` over a stand-in Kalshi client (what the event candlesticks return), beside the fake core (packages/fake-core,
// `FakeLadder`) given the same data. Both are sent the same window messages; each pair of replies must have the same shape (shape.ts) and
// the same values: the markets in order, the points. The fake core doesn't answer `next-events`; the real core's refusal of it without a
// ladder service is still checked here. Synthetic data only.

useChannelFixture();

const SERIES = 'KXSYNLADDER';
const T0 = 1_800_000_000; // on the hour
const HOUR = 3600;

interface Rig {
  channel: DataChannel;
  fake: { core: FakeCore; out: CoreToUi[] };
  /** The bars the stand-in Kalshi returns, and what it throws. */
  kalshi: { bars: Record<string, LadderCandleBar[]>; fail: Error | null };
  /** The same message to both cores, and the real core's reply and the fake core's. */
  both(message: { id: number } & Record<string, unknown>): Promise<{ real: CoreToUi; fake: CoreToUi }>;
}

function rig(): Rig {
  const kalshi: Rig['kalshi'] = { bars: {}, fail: null };
  const client: LadderClient = {
    // The events list serves only the next events, which the fake core doesn't answer: nothing here asks for them.
    eventsWithMarkets: async () => {
      if (kalshi.fail) throw kalshi.fail;
      return { events: [], skipped: 0 };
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

const next = (over: Record<string, unknown> = {}) => ({ type: 'next-events', id: 1, seriesTicker: SERIES, excludeEventTicker: null, afterTs: null, limit: 3, ...over });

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
  it('a Kalshi 404 on the history read is `Kalshi has no such series or event` with the not-found code: the fake core\'s refusal has the same form', async () => {
    const r = rig();
    r.kalshi.fail = new KalshiHttpError(404, '/events', 'not found');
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
    const { real, fake } = await r.both(hist({ id: 22 }));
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
});
