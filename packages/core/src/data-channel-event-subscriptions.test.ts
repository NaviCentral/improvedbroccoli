import { type CoreToUi, type PayoffLeg, type PayoffPresetSpec } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { CandleService } from './candle-service';
import { SyntheticKalshi } from './kalshi/synthetic';
import { asyncApi } from './storage/testing';
import {
  DataChannel,
  MAX_LIVE_SUBSCRIPTIONS,
} from './data-channel';
import { NOW, NOT_FILLING, store, sent, dropped, failures, services, setServices, reply, useChannelFixture } from './data-channel-test-support';

// The event and payoff subscriptions on the data channel, with the live hub and the event service faked.

useChannelFixture();

type LiveSpec = { ticker: string; periodMinutes: 1 | 60 | 1440; book: boolean; bars?: boolean; bookLevels?: number };
type EventSpec = { eventTicker: string; record: boolean };
type PayoffSpec = { eventTicker: string; legs: PayoffLeg[]; presets: PayoffPresetSpec[] };
/** A live hub and an event service that only note what they were asked, and whether it ended. */
function fakes(over: { throws?: boolean } = {}) {
  const lives = new Map<number, { spec: LiveSpec; ended: boolean }>();
  const events = new Map<number, { spec: EventSpec; push: (m: CoreToUi) => void; ended: boolean }>();
  const payoffs = new Map<number, { spec: PayoffSpec; push: (m: CoreToUi) => void; ended: boolean; legUpdates: PayoffSpec['legs'][]; presetUpdates: PayoffPresetSpec[][] }>();
  const live = {
    subscribe: (id: number, spec: LiveSpec) => {
      const s = { spec, ended: false };
      lives.set(id, s);
      return () => void (s.ended = true);
    },
    onFeedState: () => () => undefined,
  };
  const service = {
    subscribe: (id: number, spec: EventSpec, push: (m: CoreToUi) => void) => {
      if (over.throws) throw new Error('not built');
      const s = { spec, push, ended: false };
      events.set(id, s);
      return () => void (s.ended = true);
    },
    payoffSubscribe: (id: number, spec: PayoffSpec, push: (m: CoreToUi) => void) => {
      if (over.throws) throw new Error('not built');
      const s = { spec, push, ended: false, legUpdates: [] as PayoffSpec['legs'][], presetUpdates: [] as PayoffPresetSpec[][] };
      payoffs.set(id, s);
      return () => void (s.ended = true);
    },
    payoffLegs: (id: number, legs: PayoffSpec['legs']) => void payoffs.get(id)?.legUpdates.push(legs),
    payoffPresets: (id: number, presets: PayoffPresetSpec[]) => void payoffs.get(id)?.presetUpdates.push(presets),
  };
  return { live, service, lives, events, payoffs };
}
const withEvents = (f: ReturnType<typeof fakes>) =>
  new DataChannel({ send: (m) => sent.push(m), services: () => services, live: f.live, events: f.service, onDrop: (r) => dropped.push(r), onFailure: (x) => failures.push(x) });
const liveSub = (id: number) => ({ type: 'live-subscribe', id, ticker: `KX${id}`, periodMinutes: 1, book: false });
const eventSub = (id: number, record = false) => ({ type: 'event-subscribe', id, eventTicker: `KXEV-${id}`, record });
const legsOf = (ticker: string, quantity = 100): PayoffLeg[] => [{ ticker, side: 'yes', quantity, price: null }];
const payoffSub = (id: number) => ({ type: 'payoff-subscribe', id, eventTicker: `KXEV-${id}`, legs: legsOf(`KXEV-${id}-A`) });

describe('event subscriptions', () => {
  it('hands the service the event and its record flag, passes its pushes to the page, and ends it on request', () => {
    const f = fakes();
    const c = withEvents(f);
    c.handle(eventSub(3, false));
    c.handle(eventSub(4, true));
    expect(f.events.get(3)!.spec).toStrictEqual({ eventTicker: 'KXEV-3', record: false });
    expect(f.events.get(4)!.spec).toStrictEqual({ eventTicker: 'KXEV-4', record: true });
    const push = { type: 'event-live', id: 3, view: { eventTicker: 'KXEV-3' } } as unknown as CoreToUi;
    f.events.get(3)!.push(push);
    expect(sent.at(-1)).toBe(push);
    c.handle({ type: 'live-unsubscribe', id: 3 }); // the wrong kind ends nothing
    expect(f.events.get(3)!.ended).toBe(false);
    c.handle({ type: 'event-unsubscribe', id: 3 });
    expect(f.events.get(3)!.ended).toBe(true);
    expect(f.events.get(4)!.ended).toBe(false);
    expect(() => c.handle({ type: 'event-unsubscribe', id: 999 })).not.toThrow();
  });

  it('ends every event subscription when the channel closes, and sends nothing after', () => {
    const f = fakes();
    const c = withEvents(f);
    c.handle(eventSub(1));
    c.handle(eventSub(2));
    c.handle(liveSub(3));
    c.close();
    expect([...f.events.values()].every((s) => s.ended)).toBe(true);
    expect(f.lives.get(3)!.ended).toBe(true);
    sent.length = 0;
    f.events.get(1)!.push({ type: 'event-live', id: 1, view: {} } as unknown as CoreToUi);
    expect(sent).toEqual([]);
  });

  it('counts an event subscription as one of the page\'s live subscriptions, against the one limit, both ways', () => {
    const f = fakes();
    const c = withEvents(f);
    for (let id = 1; id < MAX_LIVE_SUBSCRIPTIONS; id++) c.handle(liveSub(id));
    c.handle(eventSub(500)); // the hundredth
    expect(f.events.has(500)).toBe(true);
    sent.length = 0;
    c.handle(liveSub(1000));
    c.handle(eventSub(1001));
    expect(sent).toEqual([
      { type: 'error', id: 1000, message: 'too many live subscriptions' },
      { type: 'error', id: 1001, message: 'too many live subscriptions' },
    ]);
    expect(f.lives.has(1000) || f.events.has(1001)).toBe(false);
    c.handle({ type: 'event-unsubscribe', id: 500 }); // one place free again
    c.handle(liveSub(1002));
    expect(f.lives.has(1002)).toBe(true);
    c.handle({ type: 'live-unsubscribe', id: 1 });
    c.handle(eventSub(1003));
    expect(f.events.has(1003)).toBe(true);
  });

  it('refuses a live subscription once events alone fill the limit', () => {
    const f = fakes();
    const c = withEvents(f);
    for (let id = 1; id <= MAX_LIVE_SUBSCRIPTIONS; id++) c.handle(eventSub(id));
    sent.length = 0;
    c.handle(liveSub(1000));
    expect(sent).toEqual([{ type: 'error', id: 1000, message: 'too many live subscriptions' }]);
    expect(f.lives.size).toBe(0);
  });

  it('does not take an id already in use, by any kind of subscription or request, and its own id is not free for the others', () => {
    const f = fakes();
    const status = { subscribe: () => () => undefined };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live: f.live, events: f.service, status, onDrop: (r) => dropped.push(r) });
    c.handle(liveSub(1));
    c.handle({ type: 'status-subscribe', id: 2 });
    c.handle(eventSub(3));
    c.handle(eventSub(1)); // a live subscription's id
    c.handle(eventSub(2)); // a status subscription's id
    c.handle(eventSub(3)); // its own kind's
    expect([...f.events.keys()]).toEqual([3]);
    expect(f.events.get(3)!.spec.eventTicker).toBe('KXEV-3');
    c.handle(liveSub(3));
    c.handle({ type: 'status-subscribe', id: 3 });
    c.handle({ type: 'search', id: 3, text: 'x', limit: 5 });
    expect(f.lives.has(3)).toBe(false);
    expect(c.inFlight).toBe(0);
    expect(dropped.filter((d) => d.includes('already in use'))).toHaveLength(6);
    expect(f.events.get(3)!.ended).toBe(false);
  });

  it('answers with an error when there is no event service, instead of leaving the page waiting', () => {
    const f = fakes();
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live: f.live, onDrop: (r) => dropped.push(r) });
    sent.length = 0;
    c.handle(eventSub(4));
    expect(sent).toEqual([{ type: 'error', id: 4, message: 'live data is not available' }]);
    c.handle(eventSub(4)); // nothing was taken: the id is still free
    expect(sent).toHaveLength(2);
  });

  it('answers with an error, and does not throw, when the service fails to start one', () => {
    const f = fakes({ throws: true });
    const c = withEvents(f);
    sent.length = 0;
    expect(() => c.handle(eventSub(4))).not.toThrow();
    expect(sent).toEqual([{ type: 'error', id: 4, message: 'the request failed' }]);
    expect(failures).toEqual(['event-subscribe: Error']);
    c.handle(eventSub(4)); // the id was not taken
    expect(sent).toHaveLength(2);
  });

  it('ends no subscription of another kind when asked to end an event subscription by its id', () => {
    const f = fakes();
    const stops = { status: 0 };
    const status = { subscribe: () => () => void (stops.status += 1) };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live: f.live, events: f.service, status, onDrop: (r) => dropped.push(r) });
    c.handle(liveSub(1));
    c.handle({ type: 'status-subscribe', id: 2 });
    c.handle(eventSub(3));
    c.handle({ type: 'event-unsubscribe', id: 1 }); // a live subscription's id
    c.handle({ type: 'event-unsubscribe', id: 2 }); // a status subscription's id
    expect(f.lives.get(1)!.ended).toBe(false);
    expect(stops.status).toBe(0);
    expect(f.events.get(3)!.ended).toBe(false);
    c.handle({ type: 'live-unsubscribe', id: 1 }); // each still ends by its own kind, so the checks above did not pass for want of a subscription
    c.handle({ type: 'status-unsubscribe', id: 2 });
    expect(f.lives.get(1)!.ended).toBe(true);
    expect(stops.status).toBe(1);
  });

  it('refuses an event subscription that reuses the id of a request still in flight', async () => {
    setServices({ store: asyncApi(store), candles: new CandleService({ client: new SyntheticKalshi({ now: () => NOW, latencyMs: 30 }), store: asyncApi(store), now: () => NOW }), catalogFilling: NOT_FILLING });
    const f = fakes();
    const c = withEvents(f);
    c.handle({ type: 'market', id: 7, ticker: 'KXSYNOLD-CUP-REDS', refresh: true });
    c.handle(eventSub(7));
    expect(f.events.size).toBe(0);
    expect(dropped).toEqual(['event-subscribe: id 7 is already in use']);
    expect(await reply(7)).toMatchObject({ type: 'market', id: 7 }); // the request is answered, and is the only reply
    expect(sent.filter((m) => 'id' in m && m.id === 7)).toHaveLength(1);
  });

  it('does not answer a malformed message that carries the id of a running subscription, whatever its kind', () => {
    const f = fakes();
    const status = { subscribe: () => () => undefined };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live: f.live, events: f.service, status, onDrop: (r) => dropped.push(r) });
    c.handle(liveSub(1));
    c.handle({ type: 'status-subscribe', id: 2 });
    c.handle(eventSub(3));
    sent.length = 0;
    for (const id of [1, 2, 3]) c.handle({ type: 'market', id, ticker: 'not a ticker', refresh: true }); // sound type and id, bad body
    expect(sent).toEqual([]); // an error here would reach the subscription's listener
    expect(c.dropped).toBe(3);
    c.handle({ type: 'market', id: 4, ticker: 'not a ticker', refresh: true }); // an id nobody uses is still answered
    expect(sent).toEqual([{ type: 'error', id: 4, message: 'invalid request' }]);
  });

  it('frees the id of a subscription whose end throws, and does not throw out of the handler', () => {
    const ended: string[] = [];
    const boom = (what: string) => () => {
      ended.push(what);
      throw new Error('boom');
    };
    const live = { subscribe: (id: number) => boom(`live ${id}`), onFeedState: () => () => undefined };
    const status = { subscribe: (id: number) => boom(`status ${id}`) };
    const events = {
      subscribe: (id: number) => boom(`event ${id}`),
      payoffSubscribe: (id: number) => boom(`payoff ${id}`),
      payoffLegs: () => undefined,
      payoffPresets: () => undefined,
    };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live, events, status, onDrop: (r) => dropped.push(r), onFailure: (x) => failures.push(x) });
    const subs: [string, unknown, string][] = [
      ['live', liveSub(1), 'live-unsubscribe'],
      ['event', eventSub(2), 'event-unsubscribe'],
      ['payoff', payoffSub(3), 'payoff-unsubscribe'],
      ['status', { type: 'status-subscribe', id: 4 }, 'status-unsubscribe'],
    ];
    for (const [, sub] of subs) c.handle(sub);
    subs.forEach(([, , off], i) => expect(() => c.handle({ type: off, id: i + 1 })).not.toThrow());
    expect(ended.sort()).toEqual(['event 2', 'live 1', 'payoff 3', 'status 4']); // each was ended once
    expect(failures).toHaveLength(4); // and each failure was logged
    for (const [, sub] of subs) c.handle(sub); // every id is free again
    expect(dropped).toEqual([]);
    expect(sent.filter((m) => m.type === 'error')).toEqual([]);
    c.handle({ type: 'event-unsubscribe', id: 2 });
    expect(ended.filter((e) => e === 'event 2')).toHaveLength(2); // the new subscription is the one ended: nothing was left behind
  });

  it('ends every subscription when the channel closes even if one of them throws as it ends', () => {
    const stopped: string[] = [];
    let feedStopped = 0;
    const live = {
      subscribe: (id: number) => () => {
        stopped.push(`live ${id}`);
        if (id === 1) throw new Error('boom');
      },
      onFeedState: () => () => {
        feedStopped += 1;
        throw new Error('late'); // the last to end throws too
      },
    };
    const status = { subscribe: (id: number) => () => void stopped.push(`status ${id}`) };
    const events = {
      subscribe: (id: number) => () => void stopped.push(`event ${id}`),
      payoffSubscribe: (id: number) => () => void stopped.push(`payoff ${id}`),
      payoffLegs: () => undefined,
      payoffPresets: () => undefined,
    };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live, events, status, onDrop: (r) => dropped.push(r), onFailure: (x) => failures.push(x) });
    c.handle(liveSub(1)); // the first to end throws
    c.handle(liveSub(2));
    c.handle({ type: 'status-subscribe', id: 3 });
    c.handle(eventSub(4));
    c.handle(payoffSub(5));
    expect(() => c.close()).not.toThrow();
    expect(stopped.sort()).toEqual(['event 4', 'live 1', 'live 2', 'payoff 5', 'status 3']);
    expect(feedStopped).toBe(1);
    expect(failures).toHaveLength(2); // both are reported
  });

  it('answers a malformed event subscription like any bad request', () => {
    const f = fakes();
    const c = withEvents(f);
    sent.length = 0;
    c.handle({ type: 'event-subscribe', id: 5, eventTicker: 'not a ticker', record: false });
    c.handle({ type: 'event-subscribe', id: 6, eventTicker: 'KXEV', record: 'no' });
    expect(sent).toEqual([
      { type: 'error', id: 5, message: 'invalid request' },
      { type: 'error', id: 6, message: 'invalid request' },
    ]);
    expect(f.events.size).toBe(0);
  });
});

describe('payoff subscriptions', () => {
  it('hands the service the payoff subscription and its legs, passes its pushes on, replaces the legs, and ends it on request', () => {
    const f = fakes();
    const c = withEvents(f);
    c.handle(payoffSub(3));
    c.handle(payoffSub(4));
    expect(f.payoffs.get(3)!.spec).toStrictEqual({ eventTicker: 'KXEV-3', legs: legsOf('KXEV-3-A'), presets: [] }); // no presets sent: none
    expect(f.events.size).toBe(0); // not an event subscription
    const push = { type: 'payoff-live', id: 3, view: { eventTicker: 'KXEV-3' } } as unknown as CoreToUi;
    f.payoffs.get(3)!.push(push);
    expect(sent.at(-1)).toBe(push);
    const next = legsOf('KXEV-3-B', 500);
    c.handle({ type: 'payoff-legs', id: 3, legs: next });
    expect(f.payoffs.get(3)!.legUpdates).toStrictEqual([next]);
    expect(f.payoffs.get(4)!.legUpdates).toEqual([]);
    c.handle({ type: 'event-unsubscribe', id: 3 }); // the wrong kind ends nothing
    c.handle({ type: 'live-unsubscribe', id: 3 });
    expect(f.payoffs.get(3)!.ended).toBe(false);
    c.handle({ type: 'payoff-unsubscribe', id: 3 });
    expect(f.payoffs.get(3)!.ended).toBe(true);
    expect(f.payoffs.get(4)!.ended).toBe(false);
    expect(() => c.handle({ type: 'payoff-unsubscribe', id: 999 })).not.toThrow();
    c.handle({ type: 'payoff-legs', id: 3, legs: next }); // ended: nothing to replace now
    expect(f.payoffs.get(3)!.legUpdates).toHaveLength(1);
  });

  it('hands the service the preset cards of a payoff subscription and replaces them', () => {
    const f = fakes();
    const c = withEvents(f);
    const cards: PayoffPresetSpec[] = [{ kind: 'above', from: 1, to: null, quantity: 100 }, { kind: 'outside', from: 0, to: 2, quantity: 250 }];
    c.handle({ ...payoffSub(3), presets: cards });
    c.handle(payoffSub(4));
    expect(f.payoffs.get(3)!.spec).toStrictEqual({ eventTicker: 'KXEV-3', legs: legsOf('KXEV-3-A'), presets: cards });
    const next: PayoffPresetSpec[] = [{ kind: 'not', from: 2, to: null, quantity: 100 }];
    c.handle({ type: 'payoff-presets', id: 3, presets: next });
    expect(f.payoffs.get(3)!.presetUpdates).toStrictEqual([next]);
    expect(f.payoffs.get(3)!.legUpdates).toEqual([]);
    expect(f.payoffs.get(4)!.presetUpdates).toEqual([]);
    c.handle({ type: 'payoff-unsubscribe', id: 3 });
    c.handle({ type: 'payoff-presets', id: 3, presets: next }); // ended: nothing to replace now
    expect(f.payoffs.get(3)!.presetUpdates).toHaveLength(1);
    expect(dropped).toEqual(['payoff-presets: id 3 is not a payoff subscription']);
  });

  it('drops payoff presets for an id that is not a payoff subscription', () => {
    const f = fakes();
    const c = withEvents(f);
    c.handle(eventSub(2));
    sent.length = 0;
    c.handle({ type: 'payoff-presets', id: 2, presets: [] });
    c.handle({ type: 'payoff-presets', id: 77, presets: [] });
    expect(dropped).toEqual(['payoff-presets: id 2 is not a payoff subscription', 'payoff-presets: id 77 is not a payoff subscription']);
    expect(c.dropped).toBe(2);
    expect(sent).toEqual([]);
  });

  it('drops a payoff subscription whose id is in use, by any kind, and frees the id when it ends', () => {
    const f = fakes();
    const c = withEvents(f);
    c.handle(liveSub(1));
    c.handle(eventSub(2));
    c.handle(payoffSub(3));
    c.handle(payoffSub(1));
    c.handle(payoffSub(2));
    c.handle(payoffSub(3));
    expect([...f.payoffs.keys()]).toEqual([3]);
    expect(dropped).toEqual(['payoff-subscribe: id 1 is already in use', 'payoff-subscribe: id 2 is already in use', 'payoff-subscribe: id 3 is already in use']);
    c.handle(eventSub(3)); // its id is not free for the others
    expect(f.events.has(3)).toBe(false);
    c.handle({ type: 'payoff-unsubscribe', id: 3 });
    c.handle(eventSub(3));
    expect(f.events.has(3)).toBe(true);
  });

  it('drops payoff legs for an id that is not a payoff subscription, whatever else holds it', () => {
    const f = fakes();
    const c = withEvents(f);
    c.handle(eventSub(2));
    sent.length = 0;
    c.handle({ type: 'payoff-legs', id: 2, legs: legsOf('KXEV-2-A') }); // an event subscription's id
    c.handle({ type: 'payoff-legs', id: 77, legs: legsOf('KXEV-77-A') }); // unknown
    expect(dropped).toEqual(['payoff-legs: id 2 is not a payoff subscription', 'payoff-legs: id 77 is not a payoff subscription']);
    expect(c.dropped).toBe(2);
    expect(sent).toEqual([]);
    expect(f.payoffs.size).toBe(0);
  });

  it('ends every payoff subscription when the channel closes, and sends nothing after', () => {
    const f = fakes();
    const c = withEvents(f);
    c.handle(payoffSub(1));
    c.handle(payoffSub(2));
    c.handle(eventSub(3));
    c.close();
    expect([...f.payoffs.values()].every((s) => s.ended)).toBe(true);
    expect(f.events.get(3)!.ended).toBe(true);
    sent.length = 0;
    f.payoffs.get(1)!.push({ type: 'payoff-live', id: 1, view: {} } as unknown as CoreToUi);
    expect(sent).toEqual([]);
  });

  it('answers a payoff subscription with an error when there is no event service or the service fails, and counts it against the limit', () => {
    const f = fakes();
    const none = new DataChannel({ send: (m) => sent.push(m), services: () => services, live: f.live, onDrop: (r) => dropped.push(r) });
    none.handle(payoffSub(4));
    expect(sent).toEqual([{ type: 'error', id: 4, message: 'live data is not available' }]);
    sent.length = 0;
    const broken = withEvents(fakes({ throws: true }));
    expect(() => broken.handle(payoffSub(5))).not.toThrow();
    expect(sent).toEqual([{ type: 'error', id: 5, message: 'the request failed' }]);
    expect(failures).toEqual(['payoff-subscribe: Error']);
    sent.length = 0;
    const c = withEvents(f);
    for (let id = 1; id < MAX_LIVE_SUBSCRIPTIONS; id++) c.handle(liveSub(id));
    c.handle(payoffSub(500)); // the hundredth
    expect(f.payoffs.has(500)).toBe(true);
    c.handle(payoffSub(501));
    expect(sent).toEqual([{ type: 'error', id: 501, message: 'too many live subscriptions' }]);
  });
});
