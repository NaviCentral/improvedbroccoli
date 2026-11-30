import { describe, expect, it } from 'vitest';
import type { CoreToUi } from '@improvedbroccoli/protocol';
import { emptyEventView, eventMarket, eventView } from './event-view';
import { FakeCore } from './fake-core';
import { EVENTS_UNAVAILABLE, MAX_FOLLOWED_SERIES, MAX_LIVE_SUBSCRIPTIONS, TOO_MANY_LIVE } from './fake-events';

const EVT = 'KXFAKE-26DEC';
const T1 = 'KXFAKE-26DEC-A';
const T2 = 'KXFAKE-26DEC-B';

function made() {
  const sent: CoreToUi[] = [];
  const core = new FakeCore({ send: (m) => sent.push(m), now: () => 1_800_000_000_000, setTimer: () => 0, clearTimer: () => undefined });
  return { core, sent };
}
const view = () => eventView(EVT, [{ ticker: T1 }, { ticker: T2 }]);

describe('event subscriptions', () => {
  it('pushes the view when a subscription starts, and to every subscription of the event at each change, carrying their own ids', () => {
    const { core, sent } = made();
    core.events.set(EVT, view());
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    expect(sent).toEqual([{ type: 'event-live', id: 1, view: view() }]);
    core.receive({ type: 'event-subscribe', id: 2, eventTicker: EVT, record: false });
    sent.length = 0;
    const next = eventView(EVT, [{ ticker: T1, yesBid: 4000 }]);
    core.events.set(EVT, next);
    expect(sent).toEqual([
      { type: 'event-live', id: 1, view: next },
      { type: 'event-live', id: 2, view: next },
    ]);
  });

  it('pushes the empty `reading` view at once for an event with no view, as the real core does, then the view when one is set, and not to another event', () => {
    const { core, sent } = made();
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    core.receive({ type: 'event-subscribe', id: 2, eventTicker: 'KXOTHER-1', record: false });
    expect(sent).toEqual([
      { type: 'event-live', id: 1, view: emptyEventView(EVT, 'reading') },
      { type: 'event-live', id: 2, view: emptyEventView('KXOTHER-1', 'reading') },
    ]);
    sent.length = 0;
    core.events.set(EVT, view());
    expect(sent).toEqual([{ type: 'event-live', id: 1, view: view() }]);
  });

  it('clear forgets the view: nothing is pushed then, a later subscription gets the `reading` view, a later set pushes again', () => {
    const { core, sent } = made();
    core.events.set(EVT, view());
    core.events.clear(EVT);
    expect(core.events.view(EVT)).toBeUndefined();
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    expect(sent).toEqual([{ type: 'event-live', id: 1, view: emptyEventView(EVT, 'reading') }]);
    core.events.set(EVT, view());
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ view: { state: 'ready' } });
  });

  it('event-unsubscribe ends it; an unknown id is ignored; both are recorded', () => {
    const { core, sent } = made();
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    core.receive({ type: 'event-unsubscribe', id: 1 });
    core.receive({ type: 'event-unsubscribe', id: 99 });
    sent.length = 0; // the `reading` view pushed at the subscribe
    core.events.set(EVT, view());
    expect(sent).toEqual([]);
    expect(core.events.subscriptions()).toEqual([]);
    expect(core.received.map((m) => m.type)).toEqual(['event-subscribe', 'event-unsubscribe', 'event-unsubscribe']);
  });

  it('drops a subscribe whose id is in use (a live or an event subscription), as the real channel does', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: T1 });
    core.receive({ type: 'live-subscribe', id: 1, ticker: T1, periodMinutes: 1, book: false });
    core.receive({ type: 'event-subscribe', id: 2, eventTicker: EVT, record: false });
    sent.length = 0;
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    core.receive({ type: 'event-subscribe', id: 2, eventTicker: 'KXOTHER-1', record: false });
    core.receive({ type: 'live-subscribe', id: 2, ticker: T1, periodMinutes: 1, book: false });
    expect(sent).toEqual([]);
    expect(core.events.subscriptions()).toEqual([{ id: 2, eventTicker: EVT }]);
  });

  it('refuseEvents answers an error with those words and holds nothing', () => {
    const { core, sent } = made();
    core.events.set(EVT, view());
    core.refuseEvents = EVENTS_UNAVAILABLE;
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'live data is not available' }]);
    core.refuseEvents = null;
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    expect(sent[1]).toMatchObject({ type: 'event-live', id: 1 });
  });

  it('refuses the 101st live subscription of any kind, as the real channel does', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: T1 });
    for (let id = 1; id <= MAX_LIVE_SUBSCRIPTIONS - 1; id++) core.receive({ type: 'live-subscribe', id, ticker: T1, periodMinutes: 1, book: false });
    core.receive({ type: 'event-subscribe', id: 500, eventTicker: EVT, record: false });
    sent.length = 0;
    core.receive({ type: 'event-subscribe', id: 501, eventTicker: EVT, record: false });
    expect(sent).toEqual([{ type: 'error', id: 501, message: TOO_MANY_LIVE }]);
  });

  it('counts the event subscriptions with the live ones: a live subscribe past the 100th is refused too', () => {
    const { core, sent } = made();
    core.addMarket({ ticker: T1 });
    for (let id = 1; id <= 50; id++) core.receive({ type: 'event-subscribe', id, eventTicker: EVT, record: false });
    for (let id = 51; id <= MAX_LIVE_SUBSCRIPTIONS; id++) core.receive({ type: 'live-subscribe', id, ticker: T1, periodMinutes: 1, book: false });
    sent.length = 0;
    core.receive({ type: 'live-subscribe', id: 501, ticker: T1, periodMinutes: 1, book: false });
    expect(sent).toEqual([{ type: 'error', id: 501, message: TOO_MANY_LIVE }]);
    core.receive({ type: 'event-unsubscribe', id: 1 });
    sent.length = 0;
    core.receive({ type: 'live-subscribe', id: 502, ticker: T1, periodMinutes: 1, book: false });
    expect(sent[0]).toMatchObject({ type: 'live', id: 502 });
  });

  it('silent: records, but pushes nothing (neither at the start nor at a change)', () => {
    const { core, sent } = made();
    core.silent = true;
    core.events.set(EVT, view());
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    core.events.set(EVT, view());
    expect(sent).toEqual([]);
    expect(core.received).toHaveLength(1);
  });

  it('a new port (reset) forgets the subscriptions but keeps the views', () => {
    const { core, sent } = made();
    core.events.set(EVT, view());
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    core.reset();
    sent.length = 0;
    core.events.set(EVT, view());
    expect(sent).toEqual([]);
    core.receive({ type: 'event-subscribe', id: 1, eventTicker: EVT, record: false });
    expect(sent).toHaveLength(1);
  });
});

describe('value, probabilities and followed series', () => {
  it('value-refresh answers value-refreshed, read for both by default, or what the script sets', () => {
    const { core, sent } = made();
    core.receive({ type: 'value-refresh', id: 3, eventTicker: EVT });
    core.events.valueRefresh = { portfolio: 'failed', positions: 'no-key' };
    core.receive({ type: 'value-refresh', id: 4, eventTicker: EVT });
    expect(sent).toEqual([
      { type: 'value-refreshed', id: 3, portfolio: 'read', positions: 'read' },
      { type: 'value-refreshed', id: 4, portfolio: 'failed', positions: 'no-key' },
    ]);
  });

  it('probabilities-set and probabilities-method answer probabilities-saved and are recorded', () => {
    const { core, sent } = made();
    const values = [
      { marketTicker: T1, value: 250 },
      { marketTicker: T2, value: null },
    ];
    core.receive({ type: 'probabilities-set', id: 1, eventTicker: EVT, values });
    core.receive({ type: 'probabilities-method', id: 2, eventTicker: EVT, method: 'shin' });
    expect(sent).toEqual([
      { type: 'probabilities-saved', id: 1 },
      { type: 'probabilities-saved', id: 2 },
    ]);
    expect(core.events.probabilitySets).toEqual([{ eventTicker: EVT, values }]);
    expect(core.events.probabilityMethods).toEqual([{ eventTicker: EVT, method: 'shin' }]);
  });

  it('refuses a probabilities save with the real words while the file is not ready, and records nothing', () => {
    const { core, sent } = made();
    core.events.ownerState = 'loading';
    core.receive({ type: 'probabilities-method', id: 1, eventTicker: EVT, method: 'shin' });
    core.events.ownerState = 'failed';
    core.receive({ type: 'probabilities-set', id: 2, eventTicker: EVT, values: [{ marketTicker: T1, value: 1 }] });
    expect(sent).toEqual([
      { type: 'error', id: 1, message: 'your probabilities are still being read; try again in a moment' },
      { type: 'error', id: 2, message: 'your probabilities could not be read, so nothing can be saved yet' },
    ]);
    expect(core.events.probabilitySets).toEqual([]);
    expect(core.events.probabilityMethods).toEqual([]);
  });

  it('followed-load answers the list (none at first, limit 200); followed-set follows once, keeps the first time, and unfollows', () => {
    const { core, sent } = made();
    core.receive({ type: 'followed-load', id: 1 });
    core.receive({ type: 'followed-set', id: 2, seriesTicker: 'KXA', follow: true });
    core.receive({ type: 'followed-set', id: 3, seriesTicker: 'KXA', follow: true });
    core.receive({ type: 'followed-set', id: 4, seriesTicker: 'KXB', follow: true });
    core.receive({ type: 'followed-set', id: 5, seriesTicker: 'KXA', follow: false });
    core.receive({ type: 'followed-set', id: 6, seriesTicker: 'KXZ', follow: false });
    const series = sent.map((m) => (m.type === 'followed' ? m.series.map((s) => s.seriesTicker) : null));
    expect(series).toEqual([[], ['KXA'], ['KXA'], ['KXA', 'KXB'], ['KXB'], ['KXB']]);
    expect(sent.every((m) => m.type === 'followed' && m.limit === 200)).toBe(true);
    expect(sent[1]).toEqual({ type: 'followed', id: 2, series: [{ seriesTicker: 'KXA', followedAt: 1_800_000_000 }], limit: 200 });
  });

  it('refuses a follow past the limit with the real words', () => {
    const { core, sent } = made();
    core.events.followed = Array.from({ length: MAX_FOLLOWED_SERIES }, (_, i) => ({ seriesTicker: `KXS${i}`, followedAt: 1 }));
    core.receive({ type: 'followed-set', id: 1, seriesTicker: 'KXNEW', follow: true });
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'at most 200 series can be followed' }]);
  });
});

describe('the view builder', () => {
  it('fills every field of the protocol type, with ready, a title and a fixed readAt', () => {
    const v = eventView(EVT, [{ ticker: T1, label: 'Yes it does' }]);
    expect(Object.keys(v).sort()).toEqual(
      ['account', 'arbitrage', 'askSum', 'bidSum', 'category', 'coverage', 'distribution', 'eventTicker', 'flowWindowSec', 'markets', 'mutuallyExclusive', 'owner', 'probability', 'readAt', 'seriesTicker', 'state', 'subTitle', 'title'].sort(),
    );
    expect(v).toMatchObject({ eventTicker: EVT, state: 'ready', title: `Fake event ${EVT}`, readAt: 1_700_000_000 });
    expect(v.markets[0]).toMatchObject({ ticker: T1, label: 'Yes it does', status: 'active', result: null, book: 'live', payout: 'one-dollar', mine: null, probability: null });
    expect(Object.keys(v.markets[0]!).sort()).toEqual(
      ['book', 'closeTs', 'label', 'last', 'mine', 'netTakerFlow', 'openInterest', 'openTs', 'payout', 'probability', 'result', 'status', 'strikeHi', 'strikeLo', 'ticker', 'value', 'volume', 'weightOfMoney', 'yesAsk', 'yesAskQty', 'yesBid', 'yesBidQty'].sort(),
    );
  });

  it('sums the best bids and asks as bookSums does: null unless every market has the side, and null with no markets', () => {
    expect(eventView(EVT, [{ ticker: T1, yesBid: 3000, yesAsk: 3500 }, { ticker: T2, yesBid: 6000, yesAsk: 6600 }])).toMatchObject({ bidSum: 9000, askSum: 10_100 });
    expect(eventView(EVT, [{ ticker: T1, yesBid: 3000, yesAsk: null }, { ticker: T2, yesBid: 6000, yesAsk: 6600 }])).toMatchObject({ bidSum: 9000, askSum: null });
    expect(eventView(EVT, [])).toMatchObject({ bidSum: null, askSum: null, markets: [] });
  });

  it('has no sum when a market is not active, as the real core prices only an active market', () => {
    const v = eventView(EVT, [{ ticker: T1, yesBid: 3000, yesAsk: 3500 }, { ticker: T2, yesBid: 6000, yesAsk: 6600, status: 'closed' }]);
    expect(v).toMatchObject({ bidSum: null, askSum: null });
    expect(v.markets[1]).toMatchObject({ yesBid: 6000, yesAsk: 6600, status: 'closed' });
  });

  it('says a ready view is not mutually exclusive (a boolean, as the real core gives it), unless over says otherwise', () => {
    expect(eventView(EVT, [{ ticker: T1 }]).mutuallyExclusive).toBe(false);
    expect(eventView(EVT, [{ ticker: T1 }], { mutuallyExclusive: true }).mutuallyExclusive).toBe(true);
  });

  it('emptyEventView is the view before a read answers: the state given, no title or rows, every reason no-fresh-event-read', () => {
    for (const state of ['reading', 'failed', 'not-found'] as const) {
      expect(emptyEventView(EVT, state)).toMatchObject({
        eventTicker: EVT,
        state,
        title: null,
        mutuallyExclusive: null,
        readAt: null,
        markets: [],
        bidSum: null,
        askSum: null,
        coverage: { kind: 'not-proven', reason: 'no-fresh-event-read' },
        arbitrage: { kind: 'withheld', reason: 'no-fresh-event-read' },
        probability: { kind: 'none', reason: 'no-fresh-event-read' },
        distribution: { kind: 'none', reason: 'no-fresh-event-read' },
      });
    }
    expect(Object.keys(emptyEventView(EVT, 'reading')).sort()).toEqual(Object.keys(eventView(EVT, [])).sort());
  });

  it('computes the weight of money from the top level, null without a live book or with both sides empty; an empty side has no size', () => {
    expect(eventMarket({ ticker: T1, yesBidQty: 300, yesAskQty: 100 }).weightOfMoney).toBe(0.75);
    expect(eventMarket({ ticker: T1, book: 'waiting' }).weightOfMoney).toBeNull();
    const empty = eventMarket({ ticker: T1, yesBid: null, yesAsk: null });
    expect(empty).toMatchObject({ weightOfMoney: null, yesBidQty: null, yesAskQty: null, last: null });
    expect(eventMarket({ ticker: T1, yesBid: 4000, yesAsk: 4200 }).last).toBe(4100);
  });

  it('over replaces any field, and a market spec any field of the row', () => {
    const v = eventView(EVT, [{ ticker: T1, mine: 250, strikeLo: 10, strikeHi: 20 }], { state: 'reading', title: null, bidSum: 1 });
    expect(v).toMatchObject({ state: 'reading', title: null, bidSum: 1 });
    expect(v.markets[0]).toMatchObject({ mine: 250, strikeLo: 10, strikeHi: 20 });
  });
});
