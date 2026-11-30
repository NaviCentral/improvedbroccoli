import { type CoreToUi, type TicketIntent, type TicketState } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { DataChannel, MAX_ACTIVE_REQUESTS, MAX_TICKET_ORDERS, MAX_TICKET_PREVIEWS, MAX_TICKET_SUBSCRIPTIONS } from './data-channel';
import { sent, dropped, failures, services, gate, idle, reply, useChannelFixture, withStore } from './data-channel-test-support';
import type { TicketService } from './ticket/ticket-service';

// The minimal ticket's requests and its state subscription on the data channel (step ticket-i, KaDesk's decision 47).

useChannelFixture();

const INTENT: TicketIntent = { ticker: 'KXTEST-26NOV17-T1', side: 'yes', action: 'buy', price: 4_000, count: 100 };
const KEY = '123e4567-e89b-12d3-a456-426614174000';
const STATE: TicketState = { position: 200, orders: [], offered: 0, others: 0, elsewhere: [] };

/** A ticket service that records every call, answers as the test says, and keeps each subscription's push. */
function fakeTicket() {
  const calls: string[] = [];
  const subs = new Map<string, { push: (s: TicketState) => void; ended: boolean }[]>();
  const f = {
    calls,
    subs,
    preview: async (_i: TicketIntent): Promise<unknown> => ({ kind: 'unavailable', reason: 'no' }),
    place: async (_i: TicketIntent, _postOnly?: boolean): Promise<unknown> => ({ kind: 'placed' }),
    take: async (_i: TicketIntent): Promise<unknown> => ({ kind: 'filled', filled: 100, left: 0 }),
    cancel: async (_k: string): Promise<unknown> => ({ kind: 'canceled' }),
    amend: async (_k: string, _p: number, _c: number): Promise<unknown> => ({ kind: 'amended', filled: 100, left: 100 }),
    close: async (_t: string): Promise<unknown> => ({ kind: 'blocked' }),
    putBack: async (_t: string): Promise<unknown> => ({ kind: 'none' }),
    throwOnSubscribe: false,
    throwOnEnd: false,
    service: undefined as unknown as TicketService,
  };
  f.service = {
    preview: (i) => {
      calls.push(`preview ${i.ticker}`);
      return f.preview(i) as never;
    },
    place: (i, postOnly) => {
      calls.push(`place ${i.ticker} ${i.price} ${i.count}`);
      return f.place(i, postOnly) as never;
    },
    take: (i) => {
      calls.push(`take ${i.ticker} ${i.price} ${i.count}`);
      return f.take(i) as never;
    },
    cancel: (k) => {
      calls.push(`cancel ${k}`);
      return f.cancel(k) as never;
    },
    amend: (k, p, c) => {
      calls.push(`amend ${k} ${p} ${c}`);
      return f.amend(k, p, c) as never;
    },
    close: (t) => {
      calls.push(`close ${t}`);
      return f.close(t) as never;
    },
    putBack: (t) => {
      calls.push(`putBack ${t}`);
      return f.putBack(t) as never;
    },
    subscribe: (ticker, push) => {
      if (f.throwOnSubscribe) throw new Error('no subscription for KXSECRET-1');
      calls.push(`subscribe ${ticker}`);
      const s = { push, ended: false };
      subs.set(ticker, [...(subs.get(ticker) ?? []), s]);
      return () => {
        s.ended = true;
        if (f.throwOnEnd) throw new Error('end failed for KXSECRET-1');
      };
    },
    stop: () => undefined,
  };
  return f;
}

const channelWith = (ticket: TicketService | undefined) =>
  new DataChannel({ send: (m) => sent.push(m), services: () => services, ...(ticket ? { ticket } : {}), onDrop: (r) => dropped.push(r), onFailure: (x) => failures.push(x) });

describe('the ticket requests', () => {
  it('routes each of the five requests to the service and answers each with its own result', async () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    f.preview = async () => ({ kind: 'unavailable', reason: 'why' });
    c.handle({ type: 'ticket-preview', id: 1, intent: INTENT });
    c.handle({ type: 'ticket-place', id: 2, intent: INTENT });
    c.handle({ type: 'ticket-cancel', id: 3, orderKey: KEY });
    c.handle({ type: 'ticket-close', id: 4, ticker: INTENT.ticker });
    c.handle({ type: 'ticket-put-back', id: 5, ticker: INTENT.ticker });
    await idle(c);
    expect(f.calls).toEqual([`preview ${INTENT.ticker}`, `place ${INTENT.ticker} 4000 100`, `cancel ${KEY}`, `close ${INTENT.ticker}`, `putBack ${INTENT.ticker}`]);
    expect(await reply(1)).toEqual({ type: 'ticket-preview-result', id: 1, preview: { kind: 'unavailable', reason: 'why' } });
    expect(await reply(2)).toEqual({ type: 'ticket-place-result', id: 2, result: { kind: 'placed' } });
    expect(await reply(3)).toEqual({ type: 'ticket-cancel-result', id: 3, result: { kind: 'canceled' } });
    expect(await reply(4)).toEqual({ type: 'ticket-close-result', id: 4, result: { kind: 'blocked' } });
    expect(await reply(5)).toEqual({ type: 'ticket-put-back-result', id: 5, result: { kind: 'none' } });
    expect(sent).toHaveLength(5);
  });

  it('hands the service the intent exactly as the page sent it', async () => {
    const f = fakeTicket();
    const seen: TicketIntent[] = [];
    f.place = async (i) => {
      seen.push(i);
      return { kind: 'placed' };
    };
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-place', id: 1, intent: INTENT });
    await idle(c);
    expect(seen).toEqual([INTENT]);
  });

  it("passes the place's post-only toggle on as the page sent it, and an absent one as undefined (fluffyfiesta's decision 15, cut 4)", async () => {
    const f = fakeTicket();
    const seen: (boolean | undefined)[] = [];
    f.place = async (_i, postOnly) => {
      seen.push(postOnly);
      return { kind: 'placed' };
    };
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-place', id: 1, intent: INTENT, postOnly: false });
    await idle(c);
    c.handle({ type: 'ticket-place', id: 2, intent: INTENT, postOnly: true });
    await idle(c);
    c.handle({ type: 'ticket-place', id: 3, intent: INTENT });
    await idle(c);
    expect(seen).toStrictEqual([false, true, undefined]);
    expect(await reply(1)).toEqual({ type: 'ticket-place-result', id: 1, result: { kind: 'placed' } });
    expect(await reply(3)).toEqual({ type: 'ticket-place-result', id: 3, result: { kind: 'placed' } });
  });

  it.each([
    ['ticket-preview', { type: 'ticket-preview', id: 1, intent: INTENT }],
    ['ticket-place', { type: 'ticket-place', id: 1, intent: INTENT }],
    ['ticket-cancel', { type: 'ticket-cancel', id: 1, orderKey: KEY }],
    ['ticket-close', { type: 'ticket-close', id: 1, ticker: INTENT.ticker }],
    ['ticket-take', { type: 'ticket-take', id: 1, intent: INTENT }],
    ['ticket-put-back', { type: 'ticket-put-back', id: 1, ticker: INTENT.ticker }],
    ['ticket-amend', { type: 'ticket-amend', id: 1, orderKey: KEY, price: 4_000, count: 100 }],
  ])('answers %s with the error when there is no ticket service, and nothing is in flight', async (_name, message) => {
    const c = channelWith(undefined);
    c.handle(message);
    await idle(c);
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'the ticket is not available' }]);
  });

  it('sends a close on its one press (no press field), and never lets a close that still carries press reach the service (the parser drops it)', async () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    for (const press of [true, false, undefined, 'true', 1]) c.handle({ type: 'ticket-close', id: 1, ticker: INTENT.ticker, press });
    await idle(c);
    expect(f.calls).toEqual([]);
    expect(sent).toHaveLength(5);
    expect(sent.every((m) => m.type === 'error' && m.id === 1)).toBe(true);
    expect(c.dropped).toBe(5);
    c.handle({ type: 'ticket-close', id: 2, ticker: INTENT.ticker });
    await idle(c);
    expect(f.calls).toEqual([`close ${INTENT.ticker}`]);
  });

  it('routes a take (one press, no press field) to the service, in the order pool, and a take preview with its flag', async () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-take', id: 1, intent: INTENT });
    c.handle({ type: 'ticket-preview', id: 2, intent: INTENT, take: true });
    await idle(c);
    expect(f.calls).toEqual([`take ${INTENT.ticker} ${INTENT.price} ${INTENT.count}`, `preview ${INTENT.ticker}`]);
    expect(sent).toContainEqual({ type: 'ticket-take-result', id: 1, result: { kind: 'filled', filled: 100, left: 0 } });
  });

  it('never lets a take that still carries press reach the service (the parser drops it, whatever its value)', async () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    for (const press of [true, false, undefined, 'true', 1]) c.handle({ type: 'ticket-take', id: 1, intent: INTENT, press });
    await idle(c);
    expect(f.calls).toEqual([]);
    expect(c.dropped).toBe(5);
    expect(sent.every((m) => m.type === 'error' && m.id === 1)).toBe(true);
  });

  it('answers a take that threw with unknown, never refused', async () => {
    const f = fakeTicket();
    f.take = async () => {
      throw new Error('boom');
    };
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-take', id: 3, intent: INTENT });
    await idle(c);
    expect(sent).toContainEqual({ type: 'ticket-take-result', id: 3, result: { kind: 'unknown' } });
  });

  it("routes a move's three fields to the service and answers it with the service's result (fluffyfiesta's decisions 29 point 1 and 30)", async () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-amend', id: 1, orderKey: KEY, price: 3_500, count: 200 });
    await idle(c);
    expect(f.calls).toEqual([`amend ${KEY} 3500 200`]);
    expect(sent).toEqual([{ type: 'ticket-amend-result', id: 1, result: { kind: 'amended', filled: 100, left: 100 } }]);
  });

  it('answers a move that threw with unknown, never refused, and logs only the error class', async () => {
    const f = fakeTicket();
    f.amend = () => Promise.reject(new Error('ZZSECRET KXSECRET-1'));
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-amend', id: 2, orderKey: KEY, price: 4_000, count: 100 });
    await idle(c);
    expect(sent).toEqual([{ type: 'ticket-amend-result', id: 2, result: { kind: 'unknown' } }]);
    expect(failures).toEqual(['ticket-amend: Error']);
  });

  it('answers a service that rejects anyway with the request\'s own result, and logs only the error class', async () => {
    const f = fakeTicket();
    const boom = () => Promise.reject(new Error('ZZSECRET KXSECRET-1'));
    f.place = boom;
    f.cancel = boom;
    f.close = boom;
    f.putBack = boom;
    f.preview = () => {
      throw new Error('ZZSECRET thrown');
    };
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-place', id: 1, intent: INTENT });
    c.handle({ type: 'ticket-preview', id: 2, intent: INTENT });
    c.handle({ type: 'ticket-cancel', id: 3, orderKey: KEY });
    c.handle({ type: 'ticket-close', id: 4, ticker: INTENT.ticker });
    c.handle({ type: 'ticket-put-back', id: 5, ticker: INTENT.ticker });
    await idle(c);
    expect(await reply(1)).toEqual({ type: 'ticket-place-result', id: 1, result: { kind: 'unknown' } });
    expect(await reply(2)).toEqual({ type: 'ticket-preview-result', id: 2, preview: { kind: 'unavailable', reason: 'failed' } });
    expect(await reply(3)).toEqual({ type: 'ticket-cancel-result', id: 3, result: { kind: 'not-confirmed' } });
    expect(await reply(4)).toEqual({ type: 'ticket-close-result', id: 4, result: { kind: 'unknown', putBack: 0 } });
    expect(await reply(5)).toEqual({ type: 'ticket-put-back-result', id: 5, result: { kind: 'refused', reason: 'unknown' } });
    expect(sent).toHaveLength(5);
    expect([...failures].sort()).toEqual(['ticket-cancel: Error', 'ticket-close: Error', 'ticket-place: Error', 'ticket-preview: Error', 'ticket-put-back: Error']);
    expect(JSON.stringify([sent, failures, dropped])).not.toContain('ZZSECRET');
  });

  it('still answers a place or a close that threw "unknown" when the failure logger throws too (never the bare error the page reads as not sent)', async () => {
    const f = fakeTicket();
    f.place = () => Promise.reject(new Error('place failed'));
    f.close = () => Promise.reject(new Error('close failed'));
    const c = new DataChannel({
      send: (m) => sent.push(m),
      services: () => services,
      ticket: f.service,
      onFailure: () => {
        throw new Error('logger failed');
      },
    });
    c.handle({ type: 'ticket-place', id: 1, intent: INTENT });
    c.handle({ type: 'ticket-close', id: 2, ticker: INTENT.ticker });
    await idle(c);
    expect(await reply(1)).toEqual({ type: 'ticket-place-result', id: 1, result: { kind: 'unknown' } });
    expect(await reply(2)).toEqual({ type: 'ticket-close-result', id: 2, result: { kind: 'unknown', putBack: 0 } });
    expect(sent).toHaveLength(2);
  });

  it('keeps the order requests in a pool of their own: the ninth is answered an error and never reaches the service', async () => {
    const f = fakeTicket();
    const g = gate();
    f.place = async () => {
      await g.wait;
      return { kind: 'placed' };
    };
    const c = channelWith(f.service);
    for (let id = 1; id <= MAX_TICKET_ORDERS; id++) c.handle({ type: 'ticket-place', id, intent: INTENT });
    expect(c.inFlight).toBe(MAX_TICKET_ORDERS);
    c.handle({ type: 'ticket-place', id: 999, intent: INTENT });
    expect(sent.at(-1)).toEqual({ type: 'error', id: 999, message: 'too many ticket requests at once; try again shortly' });
    expect(f.calls).toHaveLength(MAX_TICKET_ORDERS);
    g.open();
    await idle(c);
    expect(sent.filter((m) => m.type === 'ticket-place-result')).toHaveLength(MAX_TICKET_ORDERS);
    // the places finished: the pool is free again
    c.handle({ type: 'ticket-place', id: 1000, intent: INTENT });
    await idle(c);
    expect(sent.at(-1)).toEqual({ type: 'ticket-place-result', id: 1000, result: { kind: 'placed' } });
  });

  it('keeps the pool sizes as KaDesk\'s decision 47 sets them', () => {
    expect(MAX_TICKET_PREVIEWS).toBe(4);
    expect(MAX_TICKET_ORDERS).toBe(8);
  });

  it('does not count toward the 32 active requests: a full set of ticket requests leaves a search its place', async () => {
    const f = fakeTicket();
    const g = gate();
    f.place = async () => {
      await g.wait;
      return { kind: 'placed' };
    };
    f.preview = async () => {
      await g.wait;
      return { kind: 'unavailable', reason: 'x' };
    };
    withStore({ searchMarkets: async () => (await g.wait, []) });
    const c = channelWith(f.service);
    for (let id = 1; id <= MAX_TICKET_ORDERS; id++) c.handle({ type: 'ticket-place', id, intent: INTENT });
    for (let id = 101; id < 101 + MAX_TICKET_PREVIEWS; id++) c.handle({ type: 'ticket-preview', id, intent: INTENT });
    // the other requests still have all 32 places: 32 more are taken, the 33rd is refused
    for (let id = 200; id < 200 + MAX_ACTIVE_REQUESTS; id++) c.handle({ type: 'search', id, text: 'x', limit: 5 });
    expect(sent.filter((m) => m.type === 'error')).toEqual([]);
    c.handle({ type: 'search', id: 900, text: 'x', limit: 5 });
    expect(sent.at(-1)).toEqual({ type: 'error', id: 900, message: 'too many requests at once; try again shortly' });
    g.open();
    await idle(c);
  });

  it('lets a close through while 32 searches are in flight', async () => {
    const f = fakeTicket();
    const g = gate();
    withStore({ searchMarkets: async () => (await g.wait, []) });
    const c = channelWith(f.service);
    for (let id = 1; id <= MAX_ACTIVE_REQUESTS; id++) c.handle({ type: 'search', id, text: 'x', limit: 5 });
    c.handle({ type: 'search', id: 500, text: 'x', limit: 5 });
    expect(sent).toEqual([{ type: 'error', id: 500, message: 'too many requests at once; try again shortly' }]);
    c.handle({ type: 'ticket-close', id: 600, ticker: INTENT.ticker });
    await reply(600);
    expect(f.calls).toEqual([`close ${INTENT.ticker}`]);
    expect(sent.at(-1)).toEqual({ type: 'ticket-close-result', id: 600, result: { kind: 'blocked' } });
    g.open();
    await idle(c);
  });

  it('lets a close through while four previews are in flight, and refuses the fifth preview', async () => {
    const f = fakeTicket();
    const g = gate();
    f.preview = async () => {
      await g.wait;
      return { kind: 'unavailable', reason: 'x' };
    };
    const c = channelWith(f.service);
    for (let id = 1; id <= MAX_TICKET_PREVIEWS; id++) c.handle({ type: 'ticket-preview', id, intent: INTENT });
    c.handle({ type: 'ticket-preview', id: 50, intent: INTENT });
    expect(sent).toEqual([{ type: 'error', id: 50, message: 'too many previews at once' }]);
    expect(f.calls).toHaveLength(MAX_TICKET_PREVIEWS); // the fifth never reached the service
    c.handle({ type: 'ticket-close', id: 60, ticker: INTENT.ticker });
    await new Promise((r) => setImmediate(r));
    expect(f.calls.at(-1)).toBe(`close ${INTENT.ticker}`);
    expect(sent.at(-1)).toEqual({ type: 'ticket-close-result', id: 60, result: { kind: 'blocked' } });
    g.open();
    await idle(c);
    // the previews ended: a new one is taken again
    c.handle({ type: 'ticket-preview', id: 51, intent: INTENT });
    await idle(c);
    expect(sent.at(-1)).toEqual({ type: 'ticket-preview-result', id: 51, preview: { kind: 'unavailable', reason: 'x' } });
  });

  it('drops a ticket request that reuses an id in use, and leaves the first alone', async () => {
    const f = fakeTicket();
    const g = gate();
    f.place = async () => {
      await g.wait;
      return { kind: 'placed' };
    };
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-place', id: 7, intent: INTENT });
    c.handle({ type: 'ticket-place', id: 7, intent: INTENT });
    expect(dropped.some((d) => d.includes('already in use'))).toBe(true);
    expect(f.calls).toHaveLength(1);
    g.open();
    await idle(c);
    expect(sent).toEqual([{ type: 'ticket-place-result', id: 7, result: { kind: 'placed' } }]);
  });

  it('answers a place even when the page cancelled the request meanwhile (the order is not undone by it)', async () => {
    const f = fakeTicket();
    const g = gate();
    f.place = async () => {
      await g.wait;
      return { kind: 'unknown' };
    };
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-place', id: 1, intent: INTENT });
    c.handle({ type: 'cancel', id: 1 });
    g.open();
    await idle(c);
    expect(sent).toEqual([{ type: 'ticket-place-result', id: 1, result: { kind: 'unknown' } }]);
  });

  it('sends nothing for an answer that comes after the channel closed', async () => {
    const f = fakeTicket();
    const g = gate();
    f.close = async () => {
      await g.wait;
      return { kind: 'blocked' };
    };
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-close', id: 1, ticker: INTENT.ticker });
    c.close();
    g.open();
    await new Promise((r) => setImmediate(r));
    expect(sent).toEqual([]);
  });

  it('reads the service at each request: one handed over after the channel was built is used from then on', async () => {
    const f = fakeTicket();
    let current: TicketService | undefined;
    const c = new DataChannel({
      send: (m) => sent.push(m),
      services: () => services,
      get ticket() {
        return current;
      },
    });
    c.handle({ type: 'ticket-put-back', id: 1, ticker: INTENT.ticker });
    await idle(c);
    expect(sent.at(-1)).toEqual({ type: 'error', id: 1, message: 'the ticket is not available' });
    current = f.service;
    c.handle({ type: 'ticket-put-back', id: 2, ticker: INTENT.ticker });
    await idle(c);
    expect(sent.at(-1)).toEqual({ type: 'ticket-put-back-result', id: 2, result: { kind: 'none' } });
  });
});

describe('the ticket state subscription', () => {
  const T = INTENT.ticker;

  it('starts a subscription for the ticker, passes each pushed state to the page with its id, and ends it on request', () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-subscribe', id: 5, ticker: T });
    expect(f.calls).toEqual([`subscribe ${T}`]);
    f.subs.get(T)![0]!.push(STATE);
    expect(sent).toEqual([{ type: 'ticket-state', id: 5, state: STATE }]);
    c.handle({ type: 'ticket-unsubscribe', id: 5 });
    expect(f.subs.get(T)![0]!.ended).toBe(true);
    // the id is free again
    c.handle({ type: 'ticket-subscribe', id: 5, ticker: T });
    expect(f.subs.get(T)).toHaveLength(2);
    expect(dropped).toEqual([]);
  });

  it('passes a state the service pushes at once, before it has handed back its release', () => {
    const f = fakeTicket();
    const service: TicketService = {
      ...f.service,
      subscribe: (_t, push) => {
        push(STATE);
        return () => undefined;
      },
    };
    channelWith(service).handle({ type: 'ticket-subscribe', id: 1, ticker: T });
    expect(sent).toEqual([{ type: 'ticket-state', id: 1, state: STATE }]);
  });

  it('ignores an unsubscribe for an id that is no ticket subscription, and ends nothing else', () => {
    const f = fakeTicket();
    const ended: number[] = [];
    const live = { subscribe: (id: number) => () => void ended.push(id), onFeedState: () => () => undefined };
    const c = new DataChannel({ send: (m) => sent.push(m), services: () => services, live, ticket: f.service });
    c.handle({ type: 'live-subscribe', id: 3, ticker: 'KXA-1', periodMinutes: 60, book: false });
    c.handle({ type: 'ticket-unsubscribe', id: 3 });
    c.handle({ type: 'ticket-unsubscribe', id: 77 });
    expect(ended).toEqual([]);
  });

  it('drops a subscription with an id in use (a request, a live or a ticket subscription) and leaves the first alone', () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-subscribe', id: 1, ticker: T });
    c.handle({ type: 'ticket-subscribe', id: 1, ticker: T });
    c.handle({ type: 'search', id: 1, text: 'x', limit: 5 });
    c.handle({ type: 'live-subscribe', id: 1, ticker: 'KXA-1', periodMinutes: 60, book: false });
    expect(dropped.filter((d) => d.includes('already in use'))).toHaveLength(3);
    expect(f.subs.get(T)).toHaveLength(1);
    expect(f.subs.get(T)![0]!.ended).toBe(false);
    expect(sent).toEqual([]);
  });

  it('refuses a request that reuses the id of a ticket subscription', () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-subscribe', id: 2, ticker: T });
    c.handle({ type: 'ticket-place', id: 2, intent: INTENT });
    expect(dropped.some((d) => d.includes('ticket-place: id 2 is already in use'))).toBe(true);
    expect(f.calls).toEqual([`subscribe ${T}`]);
  });

  it('answers more than the allowed number with an error and does not subscribe', () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    for (let i = 1; i <= MAX_TICKET_SUBSCRIPTIONS; i++) c.handle({ type: 'ticket-subscribe', id: i, ticker: T });
    expect(f.subs.get(T)).toHaveLength(MAX_TICKET_SUBSCRIPTIONS);
    c.handle({ type: 'ticket-subscribe', id: 99, ticker: T });
    expect(sent.at(-1)).toEqual({ type: 'error', id: 99, message: 'too many ticket subscriptions' });
    expect(f.subs.get(T)).toHaveLength(MAX_TICKET_SUBSCRIPTIONS);
    // one ended frees a place
    c.handle({ type: 'ticket-unsubscribe', id: 1 });
    c.handle({ type: 'ticket-subscribe', id: 100, ticker: T });
    expect(f.subs.get(T)).toHaveLength(MAX_TICKET_SUBSCRIPTIONS + 1);
  });

  it('is limited apart from the live and status subscriptions', () => {
    expect(MAX_TICKET_SUBSCRIPTIONS).toBe(12); // 10 event tabs and the Account tab, with one to spare
  });

  it('answers a subscription with the error when there is no ticket service', () => {
    const c = channelWith(undefined);
    c.handle({ type: 'ticket-subscribe', id: 1, ticker: T });
    expect(sent).toEqual([{ type: 'error', id: 1, message: 'the ticket is not available' }]);
  });

  it('answers a subscription the service could not start with a fixed message, and the id stays free', () => {
    const f = fakeTicket();
    f.throwOnSubscribe = true;
    const c = channelWith(f.service);
    expect(() => c.handle({ type: 'ticket-subscribe', id: 2, ticker: T })).not.toThrow();
    expect(sent).toEqual([{ type: 'error', id: 2, message: 'the request failed' }]);
    expect(failures).toEqual(['ticket-subscribe: Error']);
    expect(JSON.stringify([sent, failures])).not.toContain('KXSECRET');
    f.throwOnSubscribe = false;
    c.handle({ type: 'ticket-subscribe', id: 2, ticker: T });
    expect(f.subs.get(T)).toHaveLength(1);
    expect(dropped).toEqual([]);
  });

  it('ends every ticket subscription when the channel closes, even if one cannot end, and sends nothing after', () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-subscribe', id: 1, ticker: T });
    c.handle({ type: 'ticket-subscribe', id: 2, ticker: 'KXTEST-26NOV17-T2' });
    f.throwOnEnd = true;
    expect(() => c.close()).not.toThrow();
    expect(f.subs.get(T)![0]!.ended).toBe(true);
    expect(f.subs.get('KXTEST-26NOV17-T2')![0]!.ended).toBe(true);
    expect(failures).toEqual(['close: ending a subscription failed', 'close: ending a subscription failed']);
    f.subs.get(T)![0]!.push(STATE);
    expect(sent).toEqual([]);
    c.handle({ type: 'ticket-subscribe', id: 3, ticker: T });
    expect(f.subs.get(T)).toHaveLength(1);
  });

  it('logs and swallows an end that throws on unsubscribe, and frees the id', () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-subscribe', id: 4, ticker: T });
    f.throwOnEnd = true;
    expect(() => c.handle({ type: 'ticket-unsubscribe', id: 4 })).not.toThrow();
    expect(failures).toEqual(['ticket-unsubscribe: ending the subscription failed']);
    f.throwOnEnd = false;
    c.handle({ type: 'ticket-subscribe', id: 4, ticker: T });
    expect(dropped).toEqual([]);
  });

  it('keeps a pushed state with the id of the subscription it belongs to', () => {
    const f = fakeTicket();
    const c = channelWith(f.service);
    c.handle({ type: 'ticket-subscribe', id: 1, ticker: T });
    c.handle({ type: 'ticket-subscribe', id: 2, ticker: 'KXTEST-26NOV17-T2' });
    const other: TicketState = { position: null, orders: [], offered: 1, others: 0, elsewhere: [] };
    f.subs.get('KXTEST-26NOV17-T2')![0]!.push(other);
    f.subs.get(T)![0]!.push(STATE);
    const states = sent.filter((m): m is Extract<CoreToUi, { type: 'ticket-state' }> => m.type === 'ticket-state');
    expect(states).toEqual([
      { type: 'ticket-state', id: 2, state: other },
      { type: 'ticket-state', id: 1, state: STATE },
    ]);
  });
});
