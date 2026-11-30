import { describe, expect, it } from 'vitest';
import type { CoreToUi, UiToCore } from '@improvedbroccoli/protocol';
import { FakeCore } from './fake-core';
import { historyMarket, nextEvent, nextEventMarket } from './fake-ladder';

const SERIES = 'KXFAKESER';
const IN_VIEW = `${SERIES}-26DEC01`;
const T0 = 1_800_000_000;

function made() {
  const sent: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => sent.push(m), now: () => T0 * 1000, setTimer: () => 0, clearTimer: () => undefined });
  return { core, sent };
}

function nextReq(over: Partial<Extract<UiToCore, { type: 'next-events' }>> = {}): UiToCore {
  return { type: 'next-events', id: 1, seriesTicker: SERIES, excludeEventTicker: null, afterTs: null, limit: 3, ...over };
}

function histReq(over: Partial<Extract<UiToCore, { type: 'event-history' }>> = {}): UiToCore {
  return { type: 'event-history', id: 2, seriesTicker: SERIES, eventTicker: IN_VIEW, periodMinutes: 60, fromTs: T0, toTs: T0 + 4 * 3600, ...over };
}

const tickers = (m: CoreToUi | undefined): string[] => (m?.type === 'next-events-result' ? m.events.map((e) => e.eventTicker) : []);

describe('the builders', () => {
  it('nextEvent fills every field, and a spec overrides each', () => {
    const e = nextEvent({ eventTicker: 'E1' });
    expect(e).toEqual({
      eventTicker: 'E1',
      title: 'Fake event E1',
      subTitle: null,
      listed: 'unopened',
      closeTs: 4_000_000_000,
      markets: [nextEventMarket({ ticker: 'E1-A' }), nextEventMarket({ ticker: 'E1-B' })],
      skipped: 0,
    });
    expect(e.markets[0]).toEqual({ ticker: 'E1-A', label: 'Outcome E1-A', status: 'active', yesBid: 4700, yesAsk: 5100, strikeLo: null, strikeHi: null });
    const o = nextEvent({ eventTicker: 'E2', title: null, subTitle: 'Sub', listed: 'open', closeTs: null, skipped: 2, markets: [{ ticker: 'M', yesBid: null, yesAsk: null, strikeLo: 5, strikeHi: 6, status: 'initialized', label: 'Five' }] });
    expect(o).toEqual({
      eventTicker: 'E2',
      title: null,
      subTitle: 'Sub',
      listed: 'open',
      closeTs: null,
      markets: [{ ticker: 'M', label: 'Five', status: 'initialized', yesBid: null, yesAsk: null, strikeLo: 5, strikeHi: 6 }],
      skipped: 2,
    });
  });
});

describe('next-events', () => {
  it('answers none for a series the test has not set: no events, skipped 0, the series named', () => {
    const { core, sent } = made();
    core.receive(nextReq());
    expect(sent).toEqual([{ type: 'next-events-result', id: 1, seriesTicker: SERIES, events: [], skipped: 0 }]);
  });

  it('answers the events earliest close first, a null close last, ties by ticker, at most `limit`', () => {
    const { core, sent } = made();
    core.ladder.setNextEvents(SERIES, [
      nextEvent({ eventTicker: 'E-NULL', closeTs: null }),
      nextEvent({ eventTicker: 'E-B', closeTs: T0 + 200 }),
      nextEvent({ eventTicker: 'E-A', closeTs: T0 + 200 }),
      nextEvent({ eventTicker: 'E-C', closeTs: T0 + 100 }),
    ]);
    core.receive(nextReq({ limit: 3 }));
    expect(tickers(sent[0])).toEqual(['E-C', 'E-A', 'E-B']);
    core.receive(nextReq({ id: 2, limit: 1 }));
    expect(tickers(sent[1])).toEqual(['E-C']);
    core.ladder.setNextEvents(SERIES, [nextEvent({ eventTicker: 'E-NULL', closeTs: null }), nextEvent({ eventTicker: 'E-X', closeTs: T0 + 5 })]);
    core.receive(nextReq({ id: 3 }));
    expect(tickers(sent[2])).toEqual(['E-X', 'E-NULL']);
  });

  it('leaves out the event in view by its ticker', () => {
    const { core, sent } = made();
    core.ladder.setNextEvents(SERIES, [nextEvent({ eventTicker: IN_VIEW, closeTs: T0 + 1 }), nextEvent({ eventTicker: 'E-N', closeTs: T0 + 2 })]);
    core.receive(nextReq({ excludeEventTicker: IN_VIEW }));
    expect(tickers(sent[0])).toEqual(['E-N']);
  });

  it('with afterTs keeps only events closing after it (an event with no close goes too)', () => {
    const { core, sent } = made();
    core.ladder.setNextEvents(SERIES, [
      nextEvent({ eventTicker: 'E-EARLY', closeTs: T0 + 100 }),
      nextEvent({ eventTicker: 'E-AT', closeTs: T0 + 200 }),
      nextEvent({ eventTicker: 'E-LATE', closeTs: T0 + 300 }),
      nextEvent({ eventTicker: 'E-NULL', closeTs: null }),
    ]);
    core.receive(nextReq({ afterTs: T0 + 200 }));
    expect(tickers(sent[0])).toEqual(['E-LATE']);
  });

  it('keeps the open entry of an event set both ways, and answers the markets and `listed` as set', () => {
    const { core, sent } = made();
    core.ladder.setNextEvents(SERIES, [nextEvent({ eventTicker: 'E-1', listed: 'unopened' }), nextEvent({ eventTicker: 'E-1', listed: 'open', markets: [{ ticker: 'E-1-Z' }] })]);
    core.receive(nextReq());
    const r = sent[0];
    expect(r?.type === 'next-events-result' && r.events).toHaveLength(1);
    expect(r).toMatchObject({ events: [{ listed: 'open', markets: [{ ticker: 'E-1-Z' }] }] });
  });

  it('says the skipped count the test gave, and answers a copy, so the test mutating its list changes nothing', () => {
    const { core, sent } = made();
    const events = [nextEvent({ eventTicker: 'E-1' })];
    core.ladder.setNextEvents(SERIES, events, { skipped: 2 });
    events[0]!.title = 'changed';
    core.receive(nextReq());
    expect(sent[0]).toMatchObject({ skipped: 2, events: [{ title: 'Fake event E-1' }] });
    core.ladder.clearNextEvents(SERIES);
    core.receive(nextReq({ id: 2 }));
    expect(sent[1]).toMatchObject({ events: [], skipped: 0 });
  });

  it('is recorded in `received`, and a bad limit is refused by the parser as `invalid request`', () => {
    const { core, sent } = made();
    core.receive(nextReq());
    expect(core.received).toEqual([nextReq()]);
    core.receive(nextReq({ id: 4, limit: 4 }));
    expect(sent[1]).toEqual({ type: 'error', id: 4, message: 'invalid request' });
    expect(core.rejected).toHaveLength(1);
  });
});

describe('event-history', () => {
  it('answers no markets and complete for an event the test has not set, naming the event and the period', () => {
    const { core, sent } = made();
    core.receive(histReq());
    expect(sent).toEqual([{ type: 'event-history-result', id: 2, eventTicker: IN_VIEW, periodMinutes: 60, markets: [], incomplete: false }]);
  });

  it('answers one point per slot, ts the slot\'s end, oldest first, the last mid carried forward and null before the first bar', () => {
    const { core, sent } = made();
    core.ladder.setHistory(IN_VIEW, 60, [historyMarket(`${IN_VIEW}-A`, [{ ts: T0 + 2 * 3600, mid: 0.4 }, { ts: T0 + 3600, mid: null }])]);
    core.receive(histReq());
    expect(sent[0]).toEqual({
      type: 'event-history-result',
      id: 2,
      eventTicker: IN_VIEW,
      periodMinutes: 60,
      markets: [
        {
          ticker: `${IN_VIEW}-A`,
          points: [
            { ts: T0 + 3600, mid: null },
            { ts: T0 + 7200, mid: 0.4 },
            { ts: T0 + 10800, mid: 0.4 },
            { ts: T0 + 14400, mid: 0.4 },
          ],
        },
      ],
      incomplete: false,
    });
  });

  it('puts a bar in the slot whose end is the first at or after it, the latest bar of a slot winning', () => {
    const { core, sent } = made();
    core.ladder.setHistory(IN_VIEW, 60, [
      historyMarket('M', [
        { ts: T0 + 1800, mid: 0.1 },
        { ts: T0 + 3600, mid: 0.2 }, // the end of slot 0
        { ts: T0 + 3601, mid: 0.7 }, // slot 1
        { ts: T0 + 5000, mid: 0.8 }, // slot 1, later: wins
      ]),
    ]);
    core.receive(histReq());
    const r = sent[0];
    expect(r?.type === 'event-history-result' && r.markets[0]!.points.map((p) => p.mid)).toEqual([0.2, 0.8, 0.8, 0.8]);
  });

  it('ignores a bar ending at or before fromTs or after the last slot', () => {
    const { core, sent } = made();
    core.ladder.setHistory(IN_VIEW, 60, [
      historyMarket('M', [
        { ts: T0, mid: 0.9 },
        { ts: T0 - 5, mid: 0.9 },
        { ts: T0 + 14401, mid: 0.9 },
      ]),
    ]);
    core.receive(histReq());
    const r = sent[0];
    expect(r?.type === 'event-history-result' && r.markets[0]!.points.map((p) => p.mid)).toEqual([null, null, null, null]);
  });

  it('keeps the markets in the order set, each with the same grid, and a slot count rounded up for a range off the grid', () => {
    const { core, sent } = made();
    core.ladder.setHistory(IN_VIEW, 1, [historyMarket('B', []), historyMarket('A', [{ ts: T0 + 100, mid: 0.5 }])]);
    core.receive(histReq({ periodMinutes: 1, toTs: T0 + 150 }));
    const r = sent[0];
    expect(r?.type === 'event-history-result' && r.markets.map((m) => m.ticker)).toEqual(['B', 'A']);
    expect(r?.type === 'event-history-result' && r.markets[1]!.points).toEqual([
      { ts: T0 + 60, mid: null },
      { ts: T0 + 120, mid: 0.5 },
      { ts: T0 + 180, mid: 0.5 },
    ]);
  });

  it('keeps each period apart: a period not set answers no markets', () => {
    const { core, sent } = made();
    core.ladder.setHistory(IN_VIEW, 1, [historyMarket('M', [])]);
    core.receive(histReq({ periodMinutes: 60 }));
    expect(sent[0]).toMatchObject({ markets: [], periodMinutes: 60 });
    core.ladder.clearHistory(IN_VIEW, 1);
    core.receive(histReq({ id: 3, periodMinutes: 1 }));
    expect(sent[1]).toMatchObject({ markets: [], periodMinutes: 1 });
  });

  it('says `incomplete` when the test asks', () => {
    const { core, sent } = made();
    core.ladder.setHistory(IN_VIEW, 60, [historyMarket('M', [])], { incomplete: true });
    core.receive(histReq());
    expect(sent[0]).toMatchObject({ incomplete: true });
  });

  it('is recorded, and a range the parser refuses is answered `invalid request`', () => {
    const { core, sent } = made();
    core.receive(histReq());
    expect(core.received).toEqual([histReq()]);
    core.receive(histReq({ id: 5, fromTs: T0, toTs: T0 }));
    expect(sent[1]).toEqual({ type: 'error', id: 5, message: 'invalid request' });
  });
});

describe('failNext', () => {
  it('refuses the next ladder request only, in the real core\'s error form, whichever kind it is', () => {
    const { core, sent } = made();
    core.ladder.failNext = 'could not reach Kalshi';
    core.receive(histReq());
    core.receive(nextReq());
    expect(sent).toEqual([
      { type: 'error', id: 2, message: 'could not reach Kalshi' },
      { type: 'next-events-result', id: 1, seriesTicker: SERIES, events: [], skipped: 0 },
    ]);
    expect(core.ladder.failNext).toBeNull();
  });

  it('carries the not-found code when asked, as the real core does for a Kalshi 404', () => {
    const { core, sent } = made();
    core.ladder.failNext = { message: 'Kalshi has no such series or event', code: 'not-found' };
    core.receive(nextReq());
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'Kalshi has no such series or event', code: 'not-found' }]);
  });

  it('with a kind, refuses only that kind: the other is answered meanwhile, and the refusal still waits for its own', () => {
    const { core, sent } = made();
    core.ladder.failNext = { message: 'no history', kind: 'event-history' };
    core.receive(nextReq());
    expect(sent).toEqual([{ type: 'next-events-result', id: 1, seriesTicker: SERIES, events: [], skipped: 0 }]);
    expect(core.ladder.failNext).toEqual({ message: 'no history', kind: 'event-history' });
    core.receive(histReq());
    expect(sent[1]).toEqual({ type: 'error', id: 2, message: 'no history' });
    expect(core.ladder.failNext).toBeNull();
  });

  it('leaves the other requests alone', () => {
    const { core, sent } = made();
    core.ladder.failNext = 'x';
    core.receive({ type: 'settings-load', id: 9 });
    expect(sent[0]).toMatchObject({ type: 'settings', id: 9 });
    expect(core.ladder.failNext).toBe('x');
  });
});

describe('the rest of the fake core', () => {
  it('answers nothing while silent (but records), and nothing after stop', () => {
    const { core, sent } = made();
    core.silent = true;
    core.receive(nextReq());
    expect(sent).toEqual([]);
    expect(core.received).toHaveLength(1);
    core.silent = false;
    core.stop();
    core.receive(nextReq({ id: 7 }));
    expect(sent).toEqual([]);
  });

  it('drops a request whose id a running subscription holds, as the real channel does', () => {
    const { core, sent } = made();
    core.receive({ type: 'live-subscribe', id: 1, ticker: 'KXFAKE-1', periodMinutes: 1, book: false });
    sent.length = 0;
    core.receive(nextReq({ id: 1 }));
    expect(sent).toEqual([]);
  });
});
