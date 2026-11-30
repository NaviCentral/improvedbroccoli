import { describe, expect, it } from 'vitest';
import type { Timers } from './data-port';
import {
  REQUEST_TIMEOUT_MS,
  RequestClient,
  RequestFailed,
  type AccountStateEvent,
  type EventLiveEvent,
  type LiveEvent,
  type PayoffLiveEvent,
  type SendPort,
  type TicketStateEvent,
} from './request-client';
import type { PayoffLeg, PayoffPresetSpec } from '@improvedbroccoli/protocol';

class FakePort implements SendPort {
  sent: { type: string; id: number; [k: string]: unknown }[] = [];
  postMessage(m: unknown): void {
    this.sent.push(m as FakePort['sent'][number]);
  }
}

class FakeTimers implements Timers {
  pending = new Map<number, { fn: () => void; ms: number }>();
  private next = 1;
  setTimeout(fn: () => void, ms: number): unknown {
    const h = this.next++;
    this.pending.set(h, { fn, ms });
    return h;
  }
  clearTimeout(h: unknown): void {
    this.pending.delete(h as number);
  }
  fireAll(): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const t of all) t.fn();
  }
}

const SPEC = { ticker: 'KXA-1', periodMinutes: 60 as const, book: false, bars: false };
const livePush = (id: number, ticker = 'KXA-1') => ({ type: 'live', id, ticker, recording: true });

function setup() {
  const timers = new FakeTimers();
  const client = new RequestClient(timers);
  const port = new FakePort();
  const events: LiveEvent[] = [];
  return { timers, client, port, events, listen: (e: LiveEvent) => events.push(e) };
}

describe('requests', () => {
  it('sends with fresh ids and matches each reply to its own request', async () => {
    const { client, port } = setup();
    client.attach(port);
    const a = client.request({ type: 'settings-load' }, 'settings');
    const b = client.request({ type: 'followed-load' }, 'followed');
    expect(port.sent.map((m) => m.id)).toEqual([1, 2]);
    client.receive({ type: 'followed', id: 2 });
    client.receive({ type: 'settings', id: 1 });
    await expect(a).resolves.toMatchObject({ id: 1 });
    await expect(b).resolves.toMatchObject({ id: 2 });
    expect(client.inFlight).toBe(0);
  });

  it("carries the error reply's not-found code into the failure, and no other code", async () => {
    const { client, port } = setup();
    client.attach(port);
    const a = client.request({ type: 'settings-load' }, 'settings');
    client.receive({ type: 'error', id: 1, message: 'words', code: 'not-found' });
    await expect(a).rejects.toMatchObject({ reason: 'refused', code: 'not-found' });
    const b = client.request({ type: 'settings-load' }, 'settings');
    client.receive({ type: 'error', id: 2, message: 'words', code: 'something-else' });
    await expect(b).rejects.toMatchObject({ reason: 'refused', code: undefined });
  });

  it('fails with the core words on an error, and on an unexpected reply type', async () => {
    const { client, port } = setup();
    client.attach(port);
    const a = client.request({ type: 'settings-load' }, 'settings');
    client.receive({ type: 'error', id: 1, message: 'invalid request' });
    await expect(a).rejects.toMatchObject({ reason: 'refused', message: 'invalid request', code: undefined });
    const b = client.request({ type: 'settings-load' }, 'settings');
    client.receive({ type: 'followed', id: 2 });
    await expect(b).rejects.toMatchObject({ reason: 'unexpected' });
  });

  it('ignores replies with an unknown id and a second reply for the same id', async () => {
    const { client, port } = setup();
    client.attach(port);
    const a = client.request({ type: 'settings-load' }, 'settings');
    client.receive({ type: 'settings', id: 99 });
    expect(client.inFlight).toBe(1);
    client.receive({ type: 'settings', id: 1 });
    client.receive({ type: 'error', id: 1, message: 'late' });
    await expect(a).resolves.toMatchObject({ id: 1 });
  });

  it('times out when no reply comes, and a late reply changes nothing', async () => {
    const { client, port, timers } = setup();
    client.attach(port);
    const a = client.request({ type: 'settings-load' }, 'settings');
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([REQUEST_TIMEOUT_MS]);
    timers.fireAll();
    await expect(a).rejects.toMatchObject({ reason: 'timeout' });
    expect(client.inFlight).toBe(0);
    client.receive({ type: 'settings', id: 1 });
  });

  it('waits for the timeout given with the request, and the default for one without', async () => {
    const { client, port, timers } = setup();
    client.attach(port);
    const a = client.request({ type: 'settings-load' }, 'settings', 120_000);
    client.request({ type: 'followed-load' }, 'followed').catch(() => {});
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([120_000, REQUEST_TIMEOUT_MS]);
    const first = [...timers.pending.keys()][0]!;
    timers.pending.get(first)!.fn();
    await expect(a).rejects.toMatchObject({ reason: 'timeout' });
  });

  it('clears the timer when the reply comes', async () => {
    const { client, port, timers } = setup();
    client.attach(port);
    const a = client.request({ type: 'settings-load' }, 'settings');
    client.receive({ type: 'settings', id: 1 });
    await a;
    expect(timers.pending.size).toBe(0);
  });

  it('fails a request in flight when the port is replaced, and a request with no port at once', async () => {
    const { client, port } = setup();
    await expect(client.request({ type: 'settings-load' }, 'settings')).rejects.toBeInstanceOf(RequestFailed);
    client.attach(port);
    const a = client.request({ type: 'settings-load' }, 'settings');
    client.attach(new FakePort());
    await expect(a).rejects.toMatchObject({ reason: 'reset' });
    expect(client.inFlight).toBe(0);
  });
});

describe('cancelling a request', () => {
  it('an abort fails the request as cancelled, sends the core one cancel for its id and clears its timer; a late reply changes nothing', async () => {
    const { client, port, timers } = setup();
    client.attach(port);
    const abort = new AbortController();
    const p = client.request({ type: 'track-record', seriesTicker: 'KXA' }, 'track-record-result', 1000, abort.signal);
    abort.abort();
    await expect(p).rejects.toMatchObject({ reason: 'cancelled' });
    expect(port.sent).toStrictEqual([
      { type: 'track-record', seriesTicker: 'KXA', id: 1 },
      { type: 'cancel', id: 1 },
    ]);
    expect(client.inFlight).toBe(0);
    expect(timers.pending.size).toBe(0);
    client.receive({ type: 'track-record-result', id: 1 });
    abort.abort();
    expect(port.sent).toHaveLength(2);
  });

  it('a signal already aborted fails the request at once and sends nothing', async () => {
    const { client, port } = setup();
    client.attach(port);
    const abort = new AbortController();
    abort.abort();
    await expect(client.request({ type: 'followed-load' }, 'followed', 1000, abort.signal)).rejects.toMatchObject({ reason: 'cancelled' });
    expect(port.sent).toStrictEqual([]);
    expect(client.inFlight).toBe(0);
  });

  it('an abort after the reply, after the timeout, or after a reset sends nothing', async () => {
    const { client, port, timers } = setup();
    client.attach(port);
    const answered = new AbortController();
    const a = client.request({ type: 'followed-load' }, 'followed', 1000, answered.signal);
    client.receive({ type: 'followed', id: 1 });
    await expect(a).resolves.toMatchObject({ id: 1 });
    answered.abort();
    const timedOut = new AbortController();
    const b = client.request({ type: 'followed-load' }, 'followed', 1000, timedOut.signal);
    timers.fireAll();
    await expect(b).rejects.toMatchObject({ reason: 'timeout' });
    timedOut.abort();
    const reset = new AbortController();
    const c = client.request({ type: 'followed-load' }, 'followed', 1000, reset.signal);
    const next = new FakePort();
    client.attach(next);
    await expect(c).rejects.toMatchObject({ reason: 'reset' });
    reset.abort();
    expect(port.sent.map((m) => m.type)).toEqual(['followed-load', 'followed-load', 'followed-load']);
    expect(next.sent).toStrictEqual([]);
  });

  it("a ticket request ignores its signal: no cancel is sent, and it still waits for its answer", async () => {
    const { client, port } = setup();
    client.attach(port);
    const abort = new AbortController();
    const intent = { ticker: 'KXA-1' } as never;
    const p = client.request({ type: 'ticket-place', intent }, 'ticket-place-result', 1000, abort.signal);
    abort.abort();
    expect(port.sent.map((m) => m.type)).toEqual(['ticket-place']);
    expect(client.inFlight).toBe(1);
    client.receive({ type: 'ticket-place-result', id: 1, result: { kind: 'unknown' } });
    await expect(p).resolves.toMatchObject({ id: 1 });
    const early = new AbortController();
    early.abort();
    const q = client.request({ type: 'ticket-cancel', orderKey: 'k' }, 'ticket-cancel-result', 1000, early.signal);
    expect(port.sent.map((m) => m.type)).toEqual(['ticket-place', 'ticket-cancel']);
    client.receive({ type: 'ticket-cancel-result', id: 2, result: { kind: 'not-confirmed' } });
    await expect(q).resolves.toMatchObject({ id: 2 });
  });

  const TICKET_DRAFTS = [
    [{ type: 'ticket-preview', intent: { ticker: 'KXA-1' } }, 'ticket-preview-result'],
    [{ type: 'ticket-place', intent: { ticker: 'KXA-1' } }, 'ticket-place-result'],
    [{ type: 'ticket-cancel', orderKey: 'k' }, 'ticket-cancel-result'],
    [{ type: 'ticket-close', ticker: 'KXA-1' }, 'ticket-close-result'],
    [{ type: 'ticket-put-back', ticker: 'KXA-1' }, 'ticket-put-back-result'],
  ] as const;

  for (const [draft, expect_] of TICKET_DRAFTS) {
    for (const when of ['before', 'after'] as const) {
      it(`a ${draft.type} ignores a signal aborted ${when} it is sent: it goes out, no cancel follows, and its answer still comes`, async () => {
        const { client, port } = setup();
        client.attach(port);
        const abort = new AbortController();
        if (when === 'before') abort.abort();
        const p = client.request(draft as never, expect_, 1000, abort.signal);
        if (when === 'after') abort.abort();
        expect(port.sent.map((m) => m.type)).toEqual([draft.type]);
        expect(client.inFlight).toBe(1);
        client.receive({ type: expect_, id: 1 });
        await expect(p).resolves.toMatchObject({ id: 1 });
        expect(port.sent).toHaveLength(1);
      });
    }
  }

  /** A signal that counts its listeners, so a test can see one is removed however the request ends. */
  function countingSignal() {
    const abort = new AbortController();
    let listeners = 0;
    const signal = abort.signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((type: string, l: EventListenerOrEventListenerObject, o?: AddEventListenerOptions) => {
      listeners++;
      add(type, l, o);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((type: string, l: EventListenerOrEventListenerObject, o?: EventListenerOptions) => {
      listeners--;
      remove(type, l, o);
    }) as typeof signal.removeEventListener;
    return { abort, signal, listeners: () => listeners };
  }

  it('stops listening to the signal however the request ends: a reply, an error reply, a timeout, a reset or a cancel', async () => {
    const { client, port, timers } = setup();
    client.attach(port);
    const ends: [string, ReturnType<typeof countingSignal>, Promise<unknown>][] = [];
    const make = (label: string) => {
      const s = countingSignal();
      const p = client.request({ type: 'followed-load' }, 'followed', 1000, s.signal);
      p.catch(() => {});
      ends.push([label, s, p]);
      expect(s.listeners()).toBe(1);
      return s;
    };
    make('reply');
    client.receive({ type: 'followed', id: 1 });
    make('error reply');
    client.receive({ type: 'error', id: 2, message: 'no' });
    const cancelled = make('cancel');
    cancelled.abort.abort();
    make('timeout');
    timers.fireAll();
    make('reset');
    client.detach();
    for (const [, p] of ends.map(([l, , q]) => [l, q] as const)) await p.catch(() => {});
    expect(ends.map(([label, s]) => [label, s.listeners()])).toEqual(['reply', 'error reply', 'cancel', 'timeout', 'reset'].map((l) => [l, 0]));
  });

  it('a request that could not be posted fails as no-port, adds no listener, and an abort after it sends nothing', async () => {
    const { client } = setup();
    let posted = 0;
    client.attach({
      postMessage() {
        posted++;
        throw new Error('closed');
      },
    });
    const s = countingSignal();
    await expect(client.request({ type: 'followed-load' }, 'followed', 1000, s.signal)).rejects.toMatchObject({ reason: 'no-port' });
    expect(s.listeners()).toBe(0);
    s.abort.abort();
    expect(posted).toBe(1);
    expect(client.inFlight).toBe(0);
  });

  it('a request with no signal is not cancelled by anything but its own ending', async () => {
    const { client, port } = setup();
    client.attach(port);
    const p = client.request({ type: 'followed-load' }, 'followed');
    client.receive({ type: 'followed', id: 1 });
    await expect(p).resolves.toMatchObject({ id: 1 });
    expect(port.sent.map((m) => m.type)).toEqual(['followed-load']);
  });
});

describe('ticket state subscriptions', () => {
  const STATE = { position: 100, orders: [], others: 0, elsewhere: [], offered: 0 };
  const statePush = (id: number) => ({ type: 'ticket-state', id, state: STATE });
  const ticketSetup = () => {
    const s = setup();
    const events: TicketStateEvent[] = [];
    return { ...s, tevents: events, tlisten: (e: TicketStateEvent) => events.push(e) };
  };

  it('subscribes with a fresh id and the ticker, and ends with one ticket-unsubscribe', () => {
    const { client, port, tlisten } = ticketSetup();
    client.attach(port);
    const stop = client.ticketState('KXA-1', tlisten);
    expect(port.sent).toStrictEqual([{ type: 'ticket-subscribe', id: 1, ticker: 'KXA-1' }]);
    stop();
    stop();
    expect(port.sent).toStrictEqual([
      { type: 'ticket-subscribe', id: 1, ticker: 'KXA-1' },
      { type: 'ticket-unsubscribe', id: 1 },
    ]);
  });

  it('takes its id from the same counter as requests and live subscriptions', () => {
    const { client, port, tlisten, listen } = ticketSetup();
    client.attach(port);
    client.live(SPEC, listen);
    client.ticketState('KXA-1', tlisten);
    client.request({ type: 'settings-load' }, 'settings').catch(() => {});
    expect(port.sent.map((m) => m.id)).toEqual([1, 2, 3]);
  });

  it('hears the state pushed under its own id, and nothing under another id', () => {
    const { client, port, tevents, tlisten } = ticketSetup();
    client.attach(port);
    client.ticketState('KXA-1', tlisten);
    client.receive(statePush(1));
    client.receive(statePush(2));
    client.receive({ type: 'ticket-state', id: 1 }); // no state
    expect(tevents).toEqual([{ kind: 'state', state: STATE }]);
  });

  it('ignores pushes after the subscription ended, and a new subscription gets a new id', () => {
    const { client, port, tevents, tlisten } = ticketSetup();
    client.attach(port);
    const stop = client.ticketState('KXA-1', tlisten);
    stop();
    client.receive(statePush(1));
    expect(tevents).toEqual([]);
    client.ticketState('KXA-1', tlisten);
    expect(port.sent[2]).toStrictEqual({ type: 'ticket-subscribe', id: 2, ticker: 'KXA-1' });
    client.receive(statePush(1)); // the old subscription's late push
    expect(tevents).toEqual([]);
  });

  it("tells the core's refusal as unavailable, in its words, and ignores an error under an id nobody waits for", () => {
    const { client, port, tevents, tlisten } = ticketSetup();
    client.attach(port);
    client.ticketState('KXA-1', tlisten);
    client.receive({ type: 'error', id: 1, message: 'the ticket is not available' });
    expect(tevents).toEqual([{ kind: 'unavailable', message: 'the ticket is not available' }]);
    client.receive({ type: 'error', id: 2, message: 'someone else' });
    expect(tevents).toHaveLength(1);
  });

  it('waits for a port, then subscribes what is wanted; a subscription ended before the port is not sent', () => {
    const { client, port, tlisten } = ticketSetup();
    client.ticketState('KXA-1', tlisten);
    const stop = client.ticketState('KXB-2', tlisten);
    stop();
    client.attach(port);
    expect(port.sent).toStrictEqual([{ type: 'ticket-subscribe', id: 1, ticker: 'KXA-1' }]);
  });

  it('tells reset when the port goes, subscribes again on the next port, and sends again on a replaced port', () => {
    const { client, port, tevents, tlisten } = ticketSetup();
    client.attach(port);
    client.ticketState('KXA-1', tlisten);
    client.detach();
    expect(tevents).toEqual([{ kind: 'reset' }]);
    const next = new FakePort();
    client.attach(next);
    expect(next.sent).toStrictEqual([{ type: 'ticket-subscribe', id: 1, ticker: 'KXA-1' }]);
    client.receive(statePush(1));
    expect(tevents).toHaveLength(2);
    const third = new FakePort();
    client.attach(third); // replaces without a detach
    expect(tevents).toHaveLength(3);
    expect(tevents[2]).toEqual({ kind: 'reset' });
    expect(third.sent).toStrictEqual([{ type: 'ticket-subscribe', id: 1, ticker: 'KXA-1' }]);
  });

  it('does not send to a detached port, and survives a listener that throws', () => {
    const { client, port } = setup();
    client.attach(port);
    const heard: TicketStateEvent[] = [];
    client.ticketState('KXA-1', () => {
      throw new Error('boom');
    });
    client.ticketState('KXB-2', (e) => heard.push(e));
    client.detach();
    expect(heard).toEqual([{ kind: 'reset' }]);
    const before = port.sent.length;
    client.ticketState('KXA-1', () => {})();
    expect(port.sent).toHaveLength(before);
  });
});

describe('account state subscriptions', () => {
  const VIEW = { account: 0, orders: [], elsewhere: [], elsewhereCount: 0, positions: [], ended: [], readAtMs: 1, funding: null };
  const viewPush = (id: number) => ({ type: 'account-state', id, state: VIEW });
  const accountSetup = () => {
    const s = setup();
    const events: AccountStateEvent[] = [];
    return { ...s, aevents: events, alisten: (e: AccountStateEvent) => events.push(e) };
  };

  it('subscribes with a fresh id, and ends with one account-unsubscribe', () => {
    const { client, port, alisten } = accountSetup();
    client.attach(port);
    const stop = client.accountState(alisten);
    expect(port.sent).toStrictEqual([{ type: 'account-subscribe', id: 1 }]);
    stop();
    stop();
    expect(port.sent).toStrictEqual([
      { type: 'account-subscribe', id: 1 },
      { type: 'account-unsubscribe', id: 1 },
    ]);
  });

  it('takes its id from the same counter as requests, live and ticket subscriptions', () => {
    const { client, port, alisten, listen } = accountSetup();
    client.attach(port);
    client.live(SPEC, listen);
    client.ticketState('KXA-1', () => {});
    client.accountState(alisten);
    client.request({ type: 'settings-load' }, 'settings').catch(() => {});
    expect(port.sent.map((m) => m.id)).toEqual([1, 2, 3, 4]);
  });

  it('hears the view pushed under its own id, and nothing under another id or with no state', () => {
    const { client, port, aevents, alisten } = accountSetup();
    client.attach(port);
    client.accountState(alisten);
    client.receive(viewPush(1));
    client.receive(viewPush(2));
    client.receive({ type: 'account-state', id: 1 });
    client.receive({ type: 'ticket-state', id: 1, state: VIEW }); // not an account push
    expect(aevents).toEqual([{ kind: 'state', state: VIEW }]);
  });

  it('ignores pushes after the subscription ended, and a new subscription gets a new id', () => {
    const { client, port, aevents, alisten } = accountSetup();
    client.attach(port);
    const stop = client.accountState(alisten);
    stop();
    client.receive(viewPush(1));
    expect(aevents).toEqual([]);
    client.accountState(alisten);
    expect(port.sent[2]).toStrictEqual({ type: 'account-subscribe', id: 2 });
    client.receive(viewPush(1));
    expect(aevents).toEqual([]);
  });

  it("tells the core's refusal as unavailable, in its words, and ignores an error under an id nobody waits for", () => {
    const { client, port, aevents, alisten } = accountSetup();
    client.attach(port);
    client.accountState(alisten);
    client.receive({ type: 'error', id: 1, message: 'the account is not available' });
    client.receive({ type: 'error', id: 1 });
    expect(aevents).toEqual([
      { kind: 'unavailable', message: 'the account is not available' },
      { kind: 'unavailable', message: '' },
    ]);
    client.receive({ type: 'error', id: 2, message: 'someone else' });
    expect(aevents).toHaveLength(2);
  });

  it('waits for a port, then subscribes what is wanted; one ended before the port is not sent', () => {
    const { client, port, alisten } = accountSetup();
    client.accountState(alisten);
    const stop = client.accountState(alisten);
    stop();
    client.attach(port);
    expect(port.sent).toStrictEqual([{ type: 'account-subscribe', id: 1 }]);
  });

  it('tells reset when the port goes, subscribes again on the next port, and sends again on a replaced port', () => {
    const { client, port, aevents, alisten } = accountSetup();
    client.attach(port);
    client.accountState(alisten);
    client.detach();
    expect(aevents).toEqual([{ kind: 'reset' }]);
    const next = new FakePort();
    client.attach(next);
    expect(next.sent).toStrictEqual([{ type: 'account-subscribe', id: 1 }]);
    client.receive(viewPush(1));
    expect(aevents).toHaveLength(2);
    const third = new FakePort();
    client.attach(third);
    expect(aevents).toHaveLength(3);
    expect(aevents[2]).toEqual({ kind: 'reset' });
    expect(third.sent).toStrictEqual([{ type: 'account-subscribe', id: 1 }]);
  });

  it('does not send to a detached port, and survives a listener that throws', () => {
    const { client, port } = setup();
    client.attach(port);
    const heard: AccountStateEvent[] = [];
    client.accountState(() => {
      throw new Error('boom');
    });
    client.accountState((e) => heard.push(e));
    client.detach();
    expect(heard).toEqual([{ kind: 'reset' }]);
    const before = port.sent.length;
    client.accountState(() => {})();
    expect(port.sent).toHaveLength(before);
  });
});

describe('event subscriptions', () => {
  const EVENT = { eventTicker: 'KXEV-1', record: false };
  const VIEW = { eventTicker: 'KXEV-1', state: 'ready', markets: [] };
  const viewPush = (id: number, view: unknown = VIEW) => ({ type: 'event-live', id, view });
  const eventSetup = () => {
    const s = setup();
    const heard: EventLiveEvent[] = [];
    return { ...s, heard, elisten: (e: EventLiveEvent) => heard.push(e) };
  };

  it('subscribes with a fresh id, the event and the record flag only, and ends with one event-unsubscribe', () => {
    const { client, port, elisten } = eventSetup();
    client.attach(port);
    const stop = client.eventLive({ ...EVENT, extra: 'not sent' } as typeof EVENT, elisten);
    expect(port.sent).toStrictEqual([{ type: 'event-subscribe', id: 1, eventTicker: 'KXEV-1', record: false }]);
    stop();
    stop();
    expect(port.sent).toStrictEqual([
      { type: 'event-subscribe', id: 1, eventTicker: 'KXEV-1', record: false },
      { type: 'event-unsubscribe', id: 1 },
    ]);
  });

  it('sends the record flag as given', () => {
    const { client, port, elisten } = eventSetup();
    client.attach(port);
    client.eventLive({ eventTicker: 'KXEV-1', record: true }, elisten);
    expect(port.sent[0]).toMatchObject({ record: true });
  });

  it('takes its id from the same counter as requests and the other subscriptions', () => {
    const { client, port, elisten, listen } = eventSetup();
    client.attach(port);
    client.live(SPEC, listen);
    client.ticketState('KXA-1', () => {});
    client.eventLive(EVENT, elisten);
    client.payoffLive({ eventTicker: 'KXEV-1', legs: [], presets: [] }, () => {});
    client.request({ type: 'settings-load' }, 'settings').catch(() => {});
    expect(port.sent.map((m) => m.id)).toEqual([1, 2, 3, 4, 5]);
  });

  it('hears the view of its own event under its own id, and nothing for another event, another id or no view', () => {
    const { client, port, heard, elisten } = eventSetup();
    client.attach(port);
    client.eventLive(EVENT, elisten);
    client.receive(viewPush(1));
    client.receive(viewPush(2));
    client.receive(viewPush(1, { ...VIEW, eventTicker: 'KXEV-2' }));
    client.receive(viewPush(1, null));
    client.receive({ type: 'event-live', id: 1 });
    client.receive({ type: 'payoff-live', id: 1, view: VIEW }); // not an event push
    client.receive({ type: 'live', id: 1, ticker: 'KXEV-1' }); // nor this
    expect(heard).toEqual([{ kind: 'view', view: VIEW }]);
  });

  it('ignores pushes after the subscription ended, and a new subscription gets a new id', () => {
    const { client, port, heard, elisten } = eventSetup();
    client.attach(port);
    const stop = client.eventLive(EVENT, elisten);
    stop();
    client.receive(viewPush(1));
    expect(heard).toEqual([]);
    client.eventLive(EVENT, elisten);
    expect(port.sent[2]).toMatchObject({ type: 'event-subscribe', id: 2 });
    client.receive(viewPush(1));
    expect(heard).toEqual([]);
  });

  it("tells the core's refusal as unavailable, in its words, and the subscription's id is never taken for a request's", async () => {
    const { client, port, heard, elisten } = eventSetup();
    client.attach(port);
    client.eventLive(EVENT, elisten);
    const pending = client.request({ type: 'settings-load' }, 'settings');
    client.receive({ type: 'error', id: 1, message: 'live data is not available' });
    client.receive({ type: 'error', id: 1 });
    expect(heard).toEqual([
      { kind: 'unavailable', message: 'live data is not available' },
      { kind: 'unavailable', message: '' },
    ]);
    expect(client.inFlight).toBe(1);
    client.receive({ type: 'settings', id: 2 });
    await expect(pending).resolves.toMatchObject({ id: 2 });
  });

  it('waits for a port, then subscribes what is wanted; one ended before the port is not sent', () => {
    const { client, port, elisten } = eventSetup();
    client.eventLive(EVENT, elisten);
    const stop = client.eventLive({ eventTicker: 'KXEV-2', record: true }, elisten);
    stop();
    client.attach(port);
    expect(port.sent).toStrictEqual([{ type: 'event-subscribe', id: 1, eventTicker: 'KXEV-1', record: false }]);
  });

  it('tells reset when the port goes, subscribes again on the next port, and sends again on a replaced port', () => {
    const { client, port, heard, elisten } = eventSetup();
    client.attach(port);
    client.eventLive(EVENT, elisten);
    client.detach();
    expect(heard).toEqual([{ kind: 'reset' }]);
    const next = new FakePort();
    client.attach(next);
    expect(next.sent).toStrictEqual([{ type: 'event-subscribe', id: 1, eventTicker: 'KXEV-1', record: false }]);
    client.receive(viewPush(1));
    expect(heard).toHaveLength(2);
    const third = new FakePort();
    client.attach(third);
    expect(heard[2]).toEqual({ kind: 'reset' });
    expect(third.sent).toStrictEqual([{ type: 'event-subscribe', id: 1, eventTicker: 'KXEV-1', record: false }]);
  });

  it('keeps its own copy of the spec, so a caller changing its object later changes nothing sent again', () => {
    const { client, port, elisten } = eventSetup();
    const spec = { eventTicker: 'KXEV-1', record: false };
    client.eventLive(spec, elisten);
    spec.eventTicker = 'KXEV-9';
    spec.record = true;
    client.attach(port);
    expect(port.sent).toStrictEqual([{ type: 'event-subscribe', id: 1, eventTicker: 'KXEV-1', record: false }]);
  });

  it('does not send to a detached port, and survives a listener that throws', () => {
    const { client, port } = setup();
    client.attach(port);
    const heard: EventLiveEvent[] = [];
    client.eventLive(EVENT, () => {
      throw new Error('boom');
    });
    client.eventLive(EVENT, (e) => heard.push(e));
    client.receive(viewPush(1));
    client.receive(viewPush(2));
    client.detach();
    expect(heard).toEqual([{ kind: 'view', view: VIEW }, { kind: 'reset' }]);
    const before = port.sent.length;
    client.eventLive(EVENT, () => {})();
    expect(port.sent).toHaveLength(before);
  });
});

describe('payoff subscriptions', () => {
  const LEG = { ticker: 'KXEV-1-A', side: 'yes' as const, quantity: 100, price: null };
  const LEG2 = { ticker: 'KXEV-1-B', side: 'no' as const, quantity: 200, price: 4500 };
  const PRESET: PayoffPresetSpec = { kind: 'above', from: 4, to: null, quantity: 100 };
  const SPEC_P = { eventTicker: 'KXEV-1', legs: [LEG], presets: [PRESET] };
  const VIEW = { eventTicker: 'KXEV-1', kind: 'bracket', legs: [LEG] };
  const viewPush = (id: number, view: unknown = VIEW) => ({ type: 'payoff-live', id, view });
  const subscribe = (id: number, legs: unknown[] = [LEG], presets: unknown[] = [PRESET]) => ({ type: 'payoff-subscribe', id, eventTicker: 'KXEV-1', legs, presets });
  const payoffSetup = () => {
    const s = setup();
    const heard: PayoffLiveEvent[] = [];
    return { ...s, heard, plisten: (e: PayoffLiveEvent) => heard.push(e) };
  };

  it('subscribes with a fresh id, the event, the legs and the presets only, and closes with one payoff-unsubscribe', () => {
    const { client, port, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive({ ...SPEC_P, extra: 'not sent' } as typeof SPEC_P, plisten);
    expect(port.sent).toStrictEqual([subscribe(1)]);
    handle.close();
    handle.close();
    expect(port.sent).toStrictEqual([subscribe(1), { type: 'payoff-unsubscribe', id: 1 }]);
  });

  it('sends new legs and new presets as updates under its id, and nothing after close', () => {
    const { client, port, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive(SPEC_P, plisten);
    handle.setLegs([LEG, LEG2]);
    handle.setPresets([]);
    handle.close();
    handle.setLegs([LEG2]);
    handle.setPresets([PRESET]);
    expect(port.sent).toStrictEqual([
      subscribe(1),
      { type: 'payoff-legs', id: 1, legs: [LEG, LEG2] },
      { type: 'payoff-presets', id: 1, presets: [] },
      { type: 'payoff-unsubscribe', id: 1 },
    ]);
  });

  it('hears the view of its own event under its own id, and nothing for another event, another id or no view', () => {
    const { client, port, heard, plisten } = payoffSetup();
    client.attach(port);
    client.payoffLive(SPEC_P, plisten);
    client.receive(viewPush(1));
    client.receive(viewPush(2));
    client.receive(viewPush(1, { ...VIEW, eventTicker: 'KXEV-2' }));
    client.receive(viewPush(1, 'not a view'));
    client.receive({ type: 'event-live', id: 1, view: VIEW }); // not a payoff push
    expect(heard).toEqual([{ kind: 'view', view: VIEW }]);
  });

  it("after the core's refusal, the next change subscribes again with the latest legs and presets, and later changes are updates", () => {
    const { client, port, heard, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive(SPEC_P, plisten);
    client.receive({ type: 'error', id: 1, message: 'too many live subscriptions' });
    expect(heard).toEqual([{ kind: 'unavailable', message: 'too many live subscriptions' }]);
    handle.setLegs([LEG2]);
    handle.setLegs([LEG]);
    expect(port.sent.slice(1)).toStrictEqual([subscribe(1, [LEG2]), { type: 'payoff-legs', id: 1, legs: [LEG] }]);
    client.receive({ type: 'error', id: 1, message: 'invalid request' });
    handle.setPresets([]);
    expect(port.sent[3]).toStrictEqual(subscribe(1, [LEG], []));
  });

  it("a view from the core after a refusal means it holds the subscription again: the next change is an update", () => {
    const { client, port, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive(SPEC_P, plisten);
    client.receive({ type: 'error', id: 1, message: 'words' });
    client.receive(viewPush(1));
    handle.setLegs([LEG2]);
    expect(port.sent[1]).toStrictEqual({ type: 'payoff-legs', id: 1, legs: [LEG2] });
  });

  it('a view for another event does not count as the core holding it again', () => {
    const { client, port, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive(SPEC_P, plisten);
    client.receive({ type: 'error', id: 1, message: 'words' });
    client.receive(viewPush(1, { ...VIEW, eventTicker: 'KXEV-2' }));
    handle.setLegs([LEG2]);
    expect(port.sent[1]).toStrictEqual(subscribe(1, [LEG2]));
  });

  it('changes made without a port are not sent, and the next port gets one subscribe with the latest legs and presets', () => {
    const { client, port, heard, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive(SPEC_P, plisten);
    client.detach();
    expect(heard).toEqual([{ kind: 'reset' }]);
    handle.setLegs([LEG2]);
    handle.setPresets([]);
    expect(port.sent).toStrictEqual([subscribe(1)]);
    const next = new FakePort();
    client.attach(next);
    expect(next.sent).toStrictEqual([subscribe(1, [LEG2], [])]);
    handle.setLegs([LEG]);
    expect(next.sent[1]).toStrictEqual({ type: 'payoff-legs', id: 1, legs: [LEG] });
  });

  it('a refused subscription is sent again on a new port as a subscribe, and its next change is an update', () => {
    const { client, port, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive(SPEC_P, plisten);
    client.receive({ type: 'error', id: 1, message: 'words' });
    const next = new FakePort();
    client.attach(next);
    expect(next.sent).toStrictEqual([subscribe(1)]);
    handle.setLegs([LEG2]);
    expect(next.sent[1]).toStrictEqual({ type: 'payoff-legs', id: 1, legs: [LEG2] });
  });

  it('a refused change made without a port stays a subscribe for the next port, not an update', () => {
    const { client, port, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive(SPEC_P, plisten);
    client.receive({ type: 'error', id: 1, message: 'words' });
    client.detach();
    handle.setLegs([LEG2]);
    const next = new FakePort();
    client.attach(next);
    expect(next.sent).toStrictEqual([subscribe(1, [LEG2])]);
  });

  it('a subscribe that could not be posted after a refusal is tried again at the next change', () => {
    const { client, plisten } = payoffSetup();
    let fail = false;
    const sent: unknown[] = [];
    client.attach({
      postMessage(m) {
        if (fail) throw new Error('closed');
        sent.push(m);
      },
    });
    const handle = client.payoffLive(SPEC_P, plisten);
    client.receive({ type: 'error', id: 1, message: 'words' });
    fail = true;
    handle.setLegs([LEG2]);
    fail = false;
    handle.setLegs([LEG]);
    expect(sent).toStrictEqual([subscribe(1), subscribe(1, [LEG])]);
  });

  it("keeps its own copies of the legs and presets, so a caller changing its arrays later changes nothing sent again", () => {
    const { client, port, plisten } = payoffSetup();
    const first: PayoffLeg = { ...LEG };
    const legs: PayoffLeg[] = [first];
    const presets: PayoffPresetSpec[] = [{ ...PRESET }];
    const handle = client.payoffLive({ eventTicker: 'KXEV-1', legs, presets }, plisten);
    first.quantity = 999;
    legs.push(LEG2);
    presets.length = 0;
    const second: PayoffLeg = { ...LEG2 };
    handle.setLegs([second]);
    second.quantity = 1;
    client.attach(port);
    expect(port.sent).toStrictEqual([subscribe(1, [LEG2], [PRESET])]);
  });

  it('copies the presets given to setPresets too, so a caller changing them later changes nothing sent again', () => {
    const { client, port, plisten } = payoffSetup();
    const handle = client.payoffLive(SPEC_P, plisten);
    const preset: PayoffPresetSpec = { kind: 'below', from: null, to: 6, quantity: 300 };
    const presets: PayoffPresetSpec[] = [preset];
    handle.setPresets(presets);
    preset.quantity = 1;
    presets.push(PRESET);
    client.attach(port);
    expect(port.sent).toStrictEqual([subscribe(1, [LEG], [{ kind: 'below', from: null, to: 6, quantity: 300 }])]);
  });

  it("sends only the protocol's fields of each leg and preset, whatever else the panel's objects carry", () => {
    const { client, port, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive({ eventTicker: 'KXEV-1', legs: [{ ...LEG, label: 'row A' } as PayoffLeg], presets: [{ ...PRESET, open: true } as PayoffPresetSpec] }, plisten);
    handle.setLegs([{ ...LEG2, onEdit: () => {} } as PayoffLeg]);
    handle.setPresets([{ ...PRESET, note: 'x' } as PayoffPresetSpec]);
    expect(port.sent).toStrictEqual([
      subscribe(1),
      { type: 'payoff-legs', id: 1, legs: [LEG2] },
      { type: 'payoff-presets', id: 1, presets: [PRESET] },
    ]);
  });

  it('tells a refusal with no words as unavailable with none', () => {
    const { client, port, heard, plisten } = payoffSetup();
    client.attach(port);
    client.payoffLive(SPEC_P, plisten);
    client.receive({ type: 'error', id: 1 });
    expect(heard).toEqual([{ kind: 'unavailable', message: '' }]);
  });

  it('after a refusal, the same legs sent again are still a subscribe (the only way to ask again without a change)', () => {
    const { client, port, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive(SPEC_P, plisten);
    client.receive({ type: 'error', id: 1, message: 'too many live subscriptions' });
    handle.setLegs([LEG]);
    expect(port.sent).toStrictEqual([subscribe(1), subscribe(1)]);
  });

  it('a closed subscription is not sent on the next port and hears nothing more', () => {
    const { client, port, heard, plisten } = payoffSetup();
    client.attach(port);
    const handle = client.payoffLive(SPEC_P, plisten);
    handle.close();
    client.receive(viewPush(1));
    client.detach();
    const next = new FakePort();
    client.attach(next);
    expect(next.sent).toStrictEqual([]);
    expect(heard).toEqual([]);
  });

  it('survives a listener that throws', () => {
    const { client, port } = setup();
    client.attach(port);
    const heard: PayoffLiveEvent[] = [];
    client.payoffLive(SPEC_P, () => {
      throw new Error('boom');
    });
    client.payoffLive(SPEC_P, (e) => heard.push(e));
    client.receive(viewPush(1));
    client.receive(viewPush(2));
    client.detach();
    expect(heard).toEqual([{ kind: 'view', view: VIEW }, { kind: 'reset' }]);
  });
});

describe('live subscriptions', () => {
  it('subscribes with a fresh id and passes the spec on, and ends with live-unsubscribe', () => {
    const { client, port, listen } = setup();
    client.attach(port);
    const stop = client.live(SPEC, listen);
    expect(port.sent).toEqual([{ type: 'live-subscribe', id: 1, ...SPEC }]);
    stop();
    stop();
    expect(port.sent[1]).toEqual({ type: 'live-unsubscribe', id: 1 });
    expect(port.sent).toHaveLength(2);
  });

  it('sends the record flag as given, and none when the spec has none', () => {
    const { client, port, listen } = setup();
    client.attach(port);
    client.live({ ...SPEC, record: true }, listen);
    client.live({ ...SPEC, record: false }, listen);
    client.live(SPEC, listen);
    expect(port.sent[0]).toStrictEqual({ type: 'live-subscribe', id: 1, ...SPEC, record: true });
    expect(port.sent[1]).toStrictEqual({ type: 'live-subscribe', id: 2, ...SPEC, record: false });
    expect(port.sent[2]).toStrictEqual({ type: 'live-subscribe', id: 3, ...SPEC });
  });

  it('hears pushes of its own id and ticker only', () => {
    const { client, port, events, listen } = setup();
    client.attach(port);
    client.live(SPEC, listen);
    client.receive(livePush(1));
    client.receive(livePush(2)); // another id
    client.receive(livePush(1, 'KXB-2')); // its id but another market
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'push' });
  });

  it('ignores pushes after the subscription ended, and a new subscription gets a new id', () => {
    const { client, port, events, listen } = setup();
    client.attach(port);
    const stop = client.live(SPEC, listen);
    stop();
    client.receive(livePush(1));
    expect(events).toEqual([]);
    client.live(SPEC, listen);
    expect(port.sent[2]).toMatchObject({ type: 'live-subscribe', id: 2 });
    client.receive(livePush(1)); // the old subscription's late push
    expect(events).toEqual([]);
  });

  it("passes the core's refusal on in its words", () => {
    const { client, port, events, listen } = setup();
    client.attach(port);
    client.live(SPEC, listen);
    client.receive({ type: 'error', id: 1, message: 'too many live subscriptions' });
    expect(events).toEqual([{ kind: 'refused', message: 'too many live subscriptions' }]);
  });

  it('waits for a port, then subscribes what is wanted; a subscription ended before the port is not sent', () => {
    const { client, port, listen } = setup();
    client.live(SPEC, listen);
    const stop = client.live({ ...SPEC, ticker: 'KXB-2' }, listen);
    stop();
    client.attach(port);
    expect(port.sent).toEqual([{ type: 'live-subscribe', id: 1, ...SPEC }]);
  });

  it('tells the listener of a reset when the port goes, and subscribes again on the next port', () => {
    const { client, port, events, listen } = setup();
    client.attach(port);
    client.live(SPEC, listen);
    client.detach();
    expect(events).toEqual([{ kind: 'reset' }]);
    const next = new FakePort();
    client.attach(next);
    expect(next.sent).toEqual([{ type: 'live-subscribe', id: 1, ...SPEC }]);
    client.receive(livePush(1));
    expect(events).toHaveLength(2);
  });

  it('tells the listener of a reset when a new port replaces the current one without a detach', () => {
    const { client, port, events, listen } = setup();
    client.attach(port);
    client.live(SPEC, listen);
    client.attach(new FakePort());
    expect(events).toEqual([{ kind: 'reset' }]);
  });

  it('does not send to a detached port, and survives a listener that throws', () => {
    const { client, port } = setup();
    client.attach(port);
    const heard: LiveEvent[] = [];
    client.live(SPEC, () => {
      throw new Error('boom');
    });
    client.live({ ...SPEC, ticker: 'KXB-2' }, (e) => heard.push(e));
    client.detach();
    expect(heard).toEqual([{ kind: 'reset' }]);
    const before = port.sent.length;
    client.live(SPEC, () => {});
    expect(port.sent).toHaveLength(before);
  });
});
