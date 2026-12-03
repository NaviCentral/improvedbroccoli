import { type CoreToUi } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import {
  DataChannel,
  MAX_LIVE_SUBSCRIPTIONS,
  MAX_STATUS_SUBSCRIPTIONS,
} from './data-channel';
import { sent, dropped, failures, services, channel, useChannelFixture } from './data-channel-test-support';

// The live-data and status subscriptions on the data channel: starting, limits, shared ids and closing.

useChannelFixture();

describe('live subscriptions', () => {
  type Spec = { ticker: string; periodMinutes: 1 | 60 | 1440; book: boolean; bars?: boolean; bookLevels?: number; record?: boolean };
  type Listener = (state: 'live' | 'reconnecting', detail: string) => void;
  function fakeLive() {
    const subs = new Map<number, { spec: Spec; push: (m: CoreToUi) => void; ended: boolean }>();
    const feedListeners = new Set<Listener>();
    let feedStops = 0;
    const live = {
      subscribe: (id: number, spec: Spec, push: (m: CoreToUi) => void) => {
        const s = { spec, push, ended: false };
        subs.set(id, s);
        return () => {
          s.ended = true;
        };
      },
      onFeedState: (l: Listener) => {
        feedListeners.add(l);
        l('live', 'connected');
        return () => {
          feedStops += 1;
          feedListeners.delete(l);
        };
      },
    };
    return { live, subs, feedListeners, feedStops: () => feedStops };
  }
  const withLive = (live: ReturnType<typeof fakeLive>['live']) =>
    new DataChannel({ send: (m) => sent.push(m), services: () => services, live, onDrop: (r) => dropped.push(r) });

  it('tells the page the state of the feed as soon as it attaches, and at every change', () => {
    const f = fakeLive();
    withLive(f.live);
    expect(sent).toEqual([{ type: 'feed', state: 'live', detail: 'connected' }]);
    [...f.feedListeners][0]!('reconnecting', 'connection lost');
    expect(sent.at(-1)).toEqual({ type: 'feed', state: 'reconnecting', detail: 'connection lost' });
  });

  it('hands the hub exactly what was asked for: the bars and bookLevels options when given, and neither when not', () => {
    const f = fakeLive();
    const c = withLive(f.live);
    c.handle({ type: 'live-subscribe', id: 1, ticker: 'KXA-1', periodMinutes: 60, book: true });
    c.handle({ type: 'live-subscribe', id: 2, ticker: 'KXA-1', periodMinutes: 60, book: true, bars: false, bookLevels: 120 });
    c.handle({ type: 'live-subscribe', id: 3, ticker: 'KXA-1', periodMinutes: 1, book: false, bars: true });
    // strict: a key that is present with the value undefined is not the same as a key that is absent
    expect(f.subs.get(1)!.spec).toStrictEqual({ ticker: 'KXA-1', periodMinutes: 60, book: true });
    expect(f.subs.get(2)!.spec).toStrictEqual({ ticker: 'KXA-1', periodMinutes: 60, book: true, bars: false, bookLevels: 120 });
    expect(f.subs.get(3)!.spec).toStrictEqual({ ticker: 'KXA-1', periodMinutes: 1, book: false, bars: true });
  });

  it('hands the hub the record flag exactly as given (true or false), and no record key when the page did not send one', () => {
    const f = fakeLive();
    const c = withLive(f.live);
    c.handle({ type: 'live-subscribe', id: 1, ticker: 'KXA-1', periodMinutes: 60, book: false, bars: false, record: true });
    c.handle({ type: 'live-subscribe', id: 2, ticker: 'KXA-1', periodMinutes: 60, book: false, bars: false, record: false });
    c.handle({ type: 'live-subscribe', id: 3, ticker: 'KXA-1', periodMinutes: 60, book: false, bars: false });
    expect(f.subs.get(1)!.spec).toStrictEqual({ ticker: 'KXA-1', periodMinutes: 60, book: false, bars: false, record: true });
    expect(f.subs.get(2)!.spec).toStrictEqual({ ticker: 'KXA-1', periodMinutes: 60, book: false, bars: false, record: false });
    expect(f.subs.get(3)!.spec).toStrictEqual({ ticker: 'KXA-1', periodMinutes: 60, book: false, bars: false });
  });

  it('starts a subscription for a valid request, and passes the pushes to the page', () => {
    const f = fakeLive();
    const c = withLive(f.live);
    sent.length = 0;
    c.handle({ type: 'live-subscribe', id: 9, ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60, book: true });
    expect(f.subs.get(9)!.spec).toEqual({ ticker: 'KXSYNBUSY-TODAY-T55', periodMinutes: 60, book: true });
    f.subs.get(9)!.push({ type: 'live', id: 9, ticker: 'KXSYNBUSY-TODAY-T55' });
    expect(sent).toEqual([{ type: 'live', id: 9, ticker: 'KXSYNBUSY-TODAY-T55' }]);
  });

  it('ends a subscription on request, and all of them (and the feed listener) when the channel closes', () => {
    const f = fakeLive();
    const c = withLive(f.live);
    c.handle({ type: 'live-subscribe', id: 1, ticker: 'KX1', periodMinutes: 1, book: false });
    c.handle({ type: 'live-subscribe', id: 2, ticker: 'KX2', periodMinutes: 1, book: false });
    c.handle({ type: 'live-unsubscribe', id: 1 });
    expect(f.subs.get(1)!.ended).toBe(true);
    expect(f.subs.get(2)!.ended).toBe(false);
    c.close();
    expect(f.subs.get(2)!.ended).toBe(true);
    expect(f.feedStops()).toBe(1);
    sent.length = 0;
    f.subs.get(2)!.push({ type: 'live', id: 2, ticker: 'KX2' }); // a push that was already on its way
    expect(sent).toEqual([]); // is not sent on a closed channel
  });

  it('does not take an id that is already in use', () => {
    const f = fakeLive();
    const c = withLive(f.live);
    c.handle({ type: 'live-subscribe', id: 1, ticker: 'KX1', periodMinutes: 1, book: false });
    c.handle({ type: 'live-subscribe', id: 1, ticker: 'KX2', periodMinutes: 1, book: false });
    expect(f.subs.size).toBe(1);
    expect(f.subs.get(1)!.spec.ticker).toBe('KX1');
    expect(dropped.some((d) => d.includes('already in use'))).toBe(true);
  });

  it('refuses more than the allowed number of live subscriptions, and recovers when one ends', () => {
    const f = fakeLive();
    const c = withLive(f.live);
    sent.length = 0;
    for (let id = 1; id <= MAX_LIVE_SUBSCRIPTIONS; id++) c.handle({ type: 'live-subscribe', id, ticker: `KX${id}`, periodMinutes: 1, book: false });
    c.handle({ type: 'live-subscribe', id: 1000, ticker: 'KXMORE', periodMinutes: 1, book: false });
    expect(sent).toEqual([{ type: 'error', id: 1000, message: 'too many live subscriptions' }]);
    c.handle({ type: 'live-unsubscribe', id: 1 });
    c.handle({ type: 'live-subscribe', id: 1001, ticker: 'KXMORE', periodMinutes: 1, book: false });
    expect(f.subs.has(1001)).toBe(true);
  });

  it('answers with an error when there is no live service, instead of leaving the page waiting', () => {
    const c = channel();
    c.handle({ type: 'live-subscribe', id: 4, ticker: 'KX', periodMinutes: 1, book: false });
    expect(sent).toEqual([{ type: 'error', id: 4, message: 'live data is not available' }]);
  });

  it('answers a malformed live subscription like any bad request, and ends nothing it does not own', () => {
    const f = fakeLive();
    const c = withLive(f.live);
    sent.length = 0;
    c.handle({ type: 'live-subscribe', id: 3, ticker: 'not a ticker', periodMinutes: 1, book: false });
    expect(sent).toEqual([{ type: 'error', id: 3, message: 'invalid request' }]);
    expect(() => c.handle({ type: 'live-unsubscribe', id: 999 })).not.toThrow();
  });
});

describe('a subscribe that throws', () => {
  const boom = () => {
    throw new Error('C:\secret\path exploded');
  };

  it('answers a live subscription with the error, logs the failure, frees the id and keeps working', () => {
    const subscribed: number[] = [];
    let throwNext = true;
    const live = {
      subscribe: (id: number) => {
        if (throwNext) return boom();
        subscribed.push(id);
        return () => undefined;
      },
      onFeedState: () => () => undefined,
    };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
    expect(() => c.handle({ type: 'live-subscribe', id: 1, ticker: 'KX1', periodMinutes: 1, book: false })).not.toThrow();
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'the request failed' }]);
    expect(failures).toEqual(['live-subscribe: Error']);
    throwNext = false;
    c.handle({ type: 'live-subscribe', id: 1, ticker: 'KX1', periodMinutes: 1, book: false }); // the id is free again
    expect(subscribed).toEqual([1]);
    expect(dropped).toEqual([]);
  });

  it('answers a status subscription with the error, logs the failure, frees the id and keeps working', () => {
    const subscribed: number[] = [];
    let throwNext = true;
    const status = {
      subscribe: (id: number) => {
        if (throwNext) return boom();
        subscribed.push(id);
        return () => undefined;
      },
    };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, status, onDrop: (r) => dropped.push(r), onFailure: (f) => failures.push(f) });
    expect(() => c.handle({ type: 'status-subscribe', id: 2 })).not.toThrow();
    expect(sent).toEqual([{ type: 'error', id: 2, message: 'the request failed' }]);
    expect(failures).toEqual(['status-subscribe: Error']);
    throwNext = false;
    c.handle({ type: 'status-subscribe', id: 2 });
    expect(subscribed).toEqual([2]);
    expect(dropped).toEqual([]);
  });
});

describe('ids shared with live subscriptions', () => {
  it('drops a request that reuses the id of a live subscription, and leaves the subscription alone', () => {
    const ended: number[] = [];
    const live = {
      subscribe: (id: number) => () => void ended.push(id),
      onFeedState: () => () => undefined,
    };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live, onDrop: (r) => dropped.push(r) });
    c.handle({ type: 'live-subscribe', id: 1, ticker: 'KX1', periodMinutes: 1, book: false });
    c.handle({ type: 'search', id: 1, text: 'x', limit: 5 });
    expect(dropped.some((d) => d.includes('already in use'))).toBe(true);
    expect(c.inFlight).toBe(0);
    expect(ended).toEqual([]);
  });
});

describe('the status stream on the data channel', () => {
  const fakeStatus = () => {
    const subs = new Map<number, { push: (m: CoreToUi) => void; ended: boolean }>();
    const status = {
      subscribe: (id: number, push: (m: CoreToUi) => void) => {
        const s = { push, ended: false };
        subs.set(id, s);
        return () => {
          s.ended = true;
        };
      },
    };
    return { subs, status };
  };
  const statusChannel = (status: ReturnType<typeof fakeStatus>['status'] | undefined) =>
    new DataChannel({ send: (m) => sent.push(m), services: () => services, status, onDrop: (r) => dropped.push(r) });

  it('starts a subscription, passes its pushes to the page, and ends it on request and when the channel closes', () => {
    const f = fakeStatus();
    const c = statusChannel(f.status);
    c.handle({ type: 'status-subscribe', id: 5 });
    f.subs.get(5)!.push({ type: 'status', id: 5, sync: { state: 'idle', kind: null, phase: null, markets: 1, syncedAt: 1 }, recording: { recording: [], flagged: [], limit: 25 } });
    expect(sent.at(-1)).toMatchObject({ type: 'status', id: 5 });
    c.handle({ type: 'status-unsubscribe', id: 5 });
    expect(f.subs.get(5)!.ended).toBe(true);
    c.handle({ type: 'status-subscribe', id: 6 });
    c.close();
    expect(f.subs.get(6)!.ended).toBe(true);
  });

  it('refuses a repeated id, more than the allowed number, and a subscription when there is no status', () => {
    const f = fakeStatus();
    const c = statusChannel(f.status);
    c.handle({ type: 'status-subscribe', id: 1 });
    c.handle({ type: 'status-subscribe', id: 1 });
    expect(dropped.join('|')).toContain('already in use');
    for (let i = 2; i <= MAX_STATUS_SUBSCRIPTIONS; i++) c.handle({ type: 'status-subscribe', id: i });
    c.handle({ type: 'status-subscribe', id: 99 });
    expect(sent.at(-1)).toEqual({ type: 'error', id: 99, message: 'too many status subscriptions' });
    const none = statusChannel(undefined);
    none.handle({ type: 'status-subscribe', id: 1 });
    expect(sent.at(-1)).toEqual({ type: 'error', id: 1, message: 'the status is not available' });
  });

  it('an id in use by a status subscription cannot be used by a request or a live subscription', () => {
    const f = fakeStatus();
    const c = statusChannel(f.status);
    c.handle({ type: 'status-subscribe', id: 7 });
    c.handle({ type: 'search', id: 7, text: 'x', limit: 5 });
    c.handle({ type: 'live-subscribe', id: 7, ticker: 'KXA-1', periodMinutes: 60, book: false });
    expect(dropped.filter((d) => d.includes('already in use'))).toHaveLength(2);
  });
});

describe("two windows' channels on the shared hubs (decision 54: the main window and the side panel's pop-out)", () => {
  it('keep their subscriptions apart though both pages count their ids from 1, and each page hears its own under its own id', () => {
    // A hub that, as the real ones do, takes a repeated id as a replacement of the subscription it held.
    const live = new Map<number, (m: CoreToUi) => void>();
    const status = new Map<number, (m: CoreToUi) => void>();
    const hubs = {
      live: {
        subscribe: (id: number, _spec: unknown, push: (m: CoreToUi) => void) => {
          live.set(id, push);
          return () => void live.delete(id);
        },
        onFeedState: () => () => undefined,
      },
      status: {
        subscribe: (id: number, push: (m: CoreToUi) => void) => {
          status.set(id, push);
          return () => void status.delete(id);
        },
      },
    };
    const mainSent: CoreToUi[] = [];
    const panelSent: CoreToUi[] = [];
    const main = new DataChannel({ send: (m) => mainSent.push(m), services: () => services, ...hubs });
    const panel = new DataChannel({ send: (m) => panelSent.push(m), services: () => services, page: 'panel', ...hubs });
    main.handle({ type: 'live-subscribe', id: 1, ticker: 'KXMAIN', periodMinutes: 60, book: true });
    panel.handle({ type: 'live-subscribe', id: 1, ticker: 'KXPANEL', periodMinutes: 60, book: true });
    main.handle({ type: 'status-subscribe', id: 2 });
    panel.handle({ type: 'status-subscribe', id: 2 });
    expect([live.size, status.size]).toEqual([2, 2]);
    for (const [id, push] of live) push({ type: 'live', id, ticker: id === 1 ? 'KXMAIN' : 'KXPANEL' });
    expect(mainSent.filter((m) => m.type === 'live')).toEqual([{ type: 'live', id: 1, ticker: 'KXMAIN' }]);
    expect(panelSent.filter((m) => m.type === 'live')).toEqual([{ type: 'live', id: 1, ticker: 'KXPANEL' }]);
    // The pop-out closing ends only its own.
    panel.close();
    expect([...live.keys(), ...status.keys()]).toEqual([1, 2]);
  });
});
