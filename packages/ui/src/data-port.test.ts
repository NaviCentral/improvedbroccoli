import { describe, expect, it } from 'vitest';
import type { FeedInfo } from './feed-marker';
import type { CoreState } from '@improvedbroccoli/protocol';
import {
  DATA_PORT_MESSAGE,
  REPLY_TIMEOUT_MS,
  channelLabel,
  feedOf,
  portFromEvent,
  watchDataPort,
  type ChannelStatus,
  type PortLike,
  type PortMessageEvent,
  type Timers,
} from './data-port';
import { RequestClient } from './request-client';

class FakePort implements PortLike {
  sent: unknown[] = [];
  closed = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  postMessage(message: unknown): void {
    this.sent.push(message);
  }
  close(): void {
    this.closed = true;
  }
  reply(data: unknown): void {
    this.onmessage?.({ data });
  }
  get loadId(): number {
    return (this.sent[0] as { id: number }).id;
  }
}

class FakeWindow {
  listeners = new Set<(e: PortMessageEvent) => void>();
  addEventListener(_t: 'message', l: (e: PortMessageEvent) => void): void {
    this.listeners.add(l);
  }
  removeEventListener(_t: 'message', l: (e: PortMessageEvent) => void): void {
    this.listeners.delete(l);
  }
  deliver(data: unknown, ports: unknown[], source: unknown = this): void {
    for (const l of [...this.listeners]) l({ data, source, ports });
  }
  hand(port: FakePort): void {
    this.deliver(DATA_PORT_MESSAGE, [port]);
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

function setup() {
  const win = new FakeWindow();
  const timers = new FakeTimers();
  const seen: ChannelStatus[] = [];
  const stop = watchDataPort(win, (s) => seen.push(s), timers);
  return { win, timers, seen, stop, last: (): ChannelStatus | undefined => seen[seen.length - 1] };
}

describe('portFromEvent', () => {
  const port = new FakePort();
  const win = {};
  it('takes the port of the preload hand-over', () => {
    expect(portFromEvent({ data: DATA_PORT_MESSAGE, source: win, ports: [port] }, win)).toBe(port);
  });
  it('ignores other data, other sources and a missing port', () => {
    expect(portFromEvent({ data: 'other', source: win, ports: [port] }, win)).toBeNull();
    expect(portFromEvent({ data: DATA_PORT_MESSAGE, source: {}, ports: [port] }, win)).toBeNull();
    expect(portFromEvent({ data: DATA_PORT_MESSAGE, source: win, ports: [] }, win)).toBeNull();
  });
  it('closes the extra ports of a hand-over that carries more than one, and keeps the first open', () => {
    const first = new FakePort();
    const second = new FakePort();
    const third = new FakePort();
    expect(portFromEvent({ data: DATA_PORT_MESSAGE, source: win, ports: [first, second, third] }, win)).toBe(first);
    expect(first.closed).toBe(false);
    expect(second.closed).toBe(true);
    expect(third.closed).toBe(true);
  });
  it('does not touch the ports of a message that is not the hand-over', () => {
    const a = new FakePort();
    const b = new FakePort();
    portFromEvent({ data: 'other', source: win, ports: [a, b] }, win);
    portFromEvent({ data: DATA_PORT_MESSAGE, source: {}, ports: [a, b] }, win);
    expect(a.closed || b.closed).toBe(false);
  });
});

describe('watchDataPort', () => {
  it('starts waiting, sends settings-load on a new port, and is connected by the settings reply', () => {
    const { win, seen, last } = setup();
    expect(seen).toEqual([{ kind: 'waiting' }]);
    const port = new FakePort();
    win.hand(port);
    expect(port.sent).toEqual([{ type: 'settings-load', id: port.loadId }]);
    port.reply({ type: 'settings', id: port.loadId, settings: {} });
    expect(last()).toEqual({ kind: 'connected' });
  });

  it('shows an error reply, with its message', () => {
    const { win, last } = setup();
    const port = new FakePort();
    win.hand(port);
    port.reply({ type: 'error', id: port.loadId, message: 'nope' });
    expect(last()).toEqual({ kind: 'error', message: 'nope' });
  });

  it('stops the timeout on an error reply, so no no-answer follows it', () => {
    const { win, timers, last } = setup();
    const port = new FakePort();
    win.hand(port);
    port.reply({ type: 'error', id: port.loadId, message: 'nope' });
    expect(timers.pending.size).toBe(0);
    timers.fireAll();
    expect(last()).toEqual({ kind: 'error', message: 'nope' });
  });

  it('shows no answer after the timeout, and still accepts a late reply', () => {
    const { win, timers, last } = setup();
    const port = new FakePort();
    win.hand(port);
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([REPLY_TIMEOUT_MS]);
    timers.fireAll();
    expect(last()).toEqual({ kind: 'no-answer' });
    port.reply({ type: 'settings', id: port.loadId, settings: {} });
    expect(last()).toEqual({ kind: 'connected' });
  });

  it('stops the timeout once answered', () => {
    const { win, timers } = setup();
    const port = new FakePort();
    win.hand(port);
    port.reply({ type: 'settings', id: port.loadId, settings: {} });
    expect(timers.pending.size).toBe(0);
  });

  it('ignores replies to other ids and malformed replies', () => {
    const { win, seen } = setup();
    const port = new FakePort();
    win.hand(port);
    const before = seen.length;
    port.reply({ type: 'settings', id: port.loadId + 1, settings: {} });
    port.reply({ type: 'error', id: port.loadId + 1, message: 'x' });
    port.reply({ type: 'settings' });
    port.reply('settings');
    port.reply(null);
    expect(seen.length).toBe(before);
  });

  it('closes the old port when a new one arrives, starts again on it, and ignores the old one', () => {
    const { win, timers, last } = setup();
    const a = new FakePort();
    win.hand(a);
    a.reply({ type: 'settings', id: a.loadId, settings: {} });
    expect(last()).toEqual({ kind: 'connected' });

    // The hand-over clears `a.onmessage`, so keep the handler: a message already on its way can still call it.
    const late = a.onmessage;
    expect(late).not.toBeNull();
    const b = new FakePort();
    win.hand(b);
    expect(a.closed).toBe(true);
    expect(a.onmessage).toBeNull();
    expect(last()).toEqual({ kind: 'waiting' });
    expect(b.sent).toHaveLength(1);
    expect(b.loadId).not.toBe(a.loadId);
    expect(timers.pending.size).toBe(1);

    // The old port's own settings-load id, so only the `port !== fresh` guard keeps this out of the status.
    late?.({ data: { type: 'error', id: a.loadId, message: 'late' } });
    expect(last()).toEqual({ kind: 'waiting' });
    late?.({ data: { type: 'settings', id: a.loadId, settings: {} } });
    expect(last()).toEqual({ kind: 'waiting' });
    b.reply({ type: 'settings', id: b.loadId, settings: {} });
    expect(last()).toEqual({ kind: 'connected' });
  });

  it('tells the status waiting before the client detaches on a port replacement', () => {
    const win = new FakeWindow();
    const timers = new FakeTimers();
    const client = new RequestClient(timers);
    let status: ChannelStatus | null = null;
    const statusAtDetach: (ChannelStatus | null)[] = [];
    const detach = client.detach.bind(client);
    client.detach = () => {
      statusAtDetach.push(status);
      detach();
    };
    watchDataPort(win, (s) => (status = s), timers, () => {}, client);
    const a = new FakePort();
    win.hand(a);
    a.reply({ type: 'settings', id: a.loadId, settings: {} });
    expect(status).toEqual({ kind: 'connected' });
    statusAtDetach.length = 0;
    win.hand(new FakePort());
    expect(statusAtDetach).toEqual([{ kind: 'waiting' }]);
  });

  it('a replaced port cancels the old port timeout', () => {
    const { win, timers, last } = setup();
    win.hand(new FakePort());
    win.hand(new FakePort());
    expect(timers.pending.size).toBe(1);
    expect(last()).toEqual({ kind: 'waiting' });
  });

  it('ignores messages that are not the hand-over', () => {
    const { win, seen } = setup();
    win.deliver('something else', [new FakePort()]);
    win.deliver(DATA_PORT_MESSAGE, [new FakePort()], {});
    win.deliver(DATA_PORT_MESSAGE, []);
    expect(seen).toEqual([{ kind: 'waiting' }]);
  });

  it('shows an error when sending throws', () => {
    const { win, timers, last } = setup();
    const port = new FakePort();
    port.postMessage = () => {
      throw new Error('closed');
    };
    win.hand(port);
    expect(last()?.kind).toBe('error');
    expect(timers.pending.size).toBe(0);
  });

  it('stop closes the port, removes the listener and cancels the timer', () => {
    const { win, timers, stop, seen } = setup();
    const port = new FakePort();
    win.hand(port);
    stop();
    expect(port.closed).toBe(true);
    expect(win.listeners.size).toBe(0);
    expect(timers.pending.size).toBe(0);
    const n = seen.length;
    port.reply({ type: 'settings', id: port.loadId, settings: {} });
    expect(seen.length).toBe(n);
  });
});

describe('the feed state', () => {
  function setupFeed() {
    const win = new FakeWindow();
    const feeds: (FeedInfo | null)[] = [];
    const seen: ChannelStatus[] = [];
    watchDataPort(win, (s) => seen.push(s), new FakeTimers(), (f) => feeds.push(f));
    return { win, feeds, seen, last: (): FeedInfo | null | undefined => feeds[feeds.length - 1] };
  }

  it('starts unknown, and stores a valid feed message from the current port', () => {
    const { win, feeds, last } = setupFeed();
    expect(feeds).toEqual([null]);
    const port = new FakePort();
    win.hand(port);
    port.reply({ type: 'feed', state: 'live', detail: 'Connected.' });
    expect(last()).toEqual({ state: 'live', detail: 'Connected.' });
    port.reply({ type: 'feed', state: 'reconnecting', detail: 'Dropped.' });
    expect(last()).toEqual({ state: 'reconnecting', detail: 'Dropped.' });
  });

  it('ignores an invalid feed message, and an id-less message of another kind', () => {
    const { win, feeds } = setupFeed();
    const port = new FakePort();
    win.hand(port);
    const before = feeds.length;
    port.reply({ type: 'feed' });
    port.reply({ type: 'feed', state: 5, detail: 'x' });
    port.reply({ type: 'feed', state: 'live' });
    port.reply({ type: 'feed', state: 'live', detail: 7 });
    port.reply({ type: 'feed', id: 1, state: 'live', detail: 'x' });
    port.reply({ type: 'something-else', state: 'live', detail: 'x' });
    port.reply('feed');
    port.reply(null);
    expect(feeds.length).toBe(before);
  });

  it('does not let a feed message disturb the settings exchange', () => {
    const { win, seen } = setupFeed();
    const port = new FakePort();
    win.hand(port);
    port.reply({ type: 'feed', state: 'live', detail: '' });
    expect(seen[seen.length - 1]).toEqual({ kind: 'waiting' });
    port.reply({ type: 'settings', id: port.loadId, settings: {} });
    expect(seen[seen.length - 1]).toEqual({ kind: 'connected' });
  });

  it('ignores a feed message from an old port', () => {
    const { win, feeds, last } = setupFeed();
    const a = new FakePort();
    win.hand(a);
    a.reply({ type: 'feed', state: 'live', detail: 'a' });
    // The hand-over clears `a.onmessage`, so keep the handler: a message already on its way can still call it.
    const late = a.onmessage;
    expect(late).not.toBeNull();
    const b = new FakePort();
    win.hand(b);
    const before = feeds.length;
    late?.({ data: { type: 'feed', state: 'live', detail: 'late from a' } });
    // Without the guard in data-port.ts the late message would be stored here, and the feed would read live.
    expect(feeds.length).toBe(before);
    expect(last()).toBeNull();
    b.reply({ type: 'feed', state: 'connecting', detail: 'b' });
    expect(last()).toEqual({ state: 'connecting', detail: 'b' });
  });

  it('resets to unknown on a new port, until the new channel says', () => {
    const { win, last } = setupFeed();
    const a = new FakePort();
    win.hand(a);
    a.reply({ type: 'feed', state: 'live', detail: 'a' });
    expect(last()?.state).toBe('live');
    const b = new FakePort();
    win.hand(b);
    expect(last()).toBeNull();
    b.reply({ type: 'feed', state: 'connecting', detail: 'b' });
    expect(last()).toEqual({ state: 'connecting', detail: 'b' });
  });

  it('keeps working with no feed callback given', () => {
    const { win } = setup();
    const port = new FakePort();
    win.hand(port);
    expect(() => port.reply({ type: 'feed', state: 'live', detail: '' })).not.toThrow();
  });

  it('feedOf reads only the right shape', () => {
    expect(feedOf({ type: 'feed', state: 'no-key', detail: 'd' })).toEqual({ state: 'no-key', detail: 'd' });
    expect(feedOf({ type: 'feed', id: 3, state: 'live', detail: 'd' })).toBeNull();
    expect(feedOf({ type: 'feed', state: 'live' })).toBeNull();
    expect(feedOf(undefined)).toBeNull();
  });
});

describe('channelLabel', () => {
  const connected: ChannelStatus = { kind: 'connected' };
  const waiting: ChannelStatus = { kind: 'waiting' };
  const noAnswer: ChannelStatus = { kind: 'no-answer' };
  const error: ChannelStatus = { kind: 'error', message: 'boom' };
  const states: (CoreState | null)[] = [null, 'starting', 'ready', 'restarting', 'gave-up', 'stopping'];

  it('is calm only when connected, and shows the error text, once the core is ready', () => {
    expect(channelLabel(connected, 'ready').tone).toBe('ok');
    expect(channelLabel(waiting, 'ready').tone).toBe('wait');
    expect(channelLabel(noAnswer, 'ready').tone).toBe('bad');
    const e = channelLabel(error, 'ready');
    expect(e.tone).toBe('bad');
    expect(e.text).toContain('boom');
  });

  it('is never connected while the core restarts or stops, whatever the channel last said', () => {
    for (const core of ['restarting', 'stopping'] as const) {
      for (const status of [connected, waiting, noAnswer, error]) {
        expect(channelLabel(status, core)).toEqual({ text: 'Waiting for the core', tone: 'wait' });
      }
    }
  });

  it('is bad once the core gave up, whatever the channel last said', () => {
    for (const status of [connected, waiting, noAnswer, error]) {
      const l = channelLabel(status, 'gave-up');
      expect(l.tone).toBe('bad');
      expect(l.text).toMatch(/will not restart/);
    }
  });

  it('shows no answer as bad only when the core is ready, and as waiting otherwise', () => {
    for (const core of states) {
      const l = channelLabel(noAnswer, core);
      if (core === 'ready' || core === 'gave-up') expect(l.tone).toBe('bad');
      else expect(l).toEqual({ text: 'Waiting for the core', tone: 'wait' });
    }
    expect(channelLabel(noAnswer, undefined).tone).toBe('wait');
    expect(channelLabel(noAnswer, 'starting').text).not.toMatch(/No answer/);
  });

  it('shows connected and errors as before while the core is starting or not yet known', () => {
    for (const core of [null, undefined, 'starting'] as const) {
      expect(channelLabel(connected, core).tone).toBe('ok');
      expect(channelLabel(error, core).tone).toBe('bad');
      expect(channelLabel(waiting, core).tone).toBe('wait');
    }
  });
});

describe('watchDataPort with a request client', () => {
  function withClient() {
    const win = new FakeWindow();
    const timers = new FakeTimers();
    const client = new RequestClient(timers);
    const pushes: unknown[] = [];
    const seen: ChannelStatus[] = [];
    const stop = watchDataPort(win, (s) => seen.push(s), timers, () => {}, client);
    client.live({ ticker: 'KXA-1', periodMinutes: 60, book: false, bars: false }, (e) => pushes.push(e));
    return { win, timers, client, pushes, seen, stop };
  }
  const push = (id: number, ticker = 'KXA-1') => ({ type: 'live', id, ticker, quote: { last: 4200, yesBid: 0, yesAsk: 10000, volume: null, openInterest: null, ts: 1 } });

  it('sends settings-load first on a new port, then the wanted subscription, with ids that differ', () => {
    const { win, client } = withClient();
    const port = new FakePort();
    win.hand(port);
    const sent = port.sent as { type: string; id: number }[];
    expect(sent.map((m) => m.type)).toEqual(['settings-load', 'live-subscribe']);
    expect(sent[0]!.id).not.toBe(sent[1]!.id);
    expect(client.nextId()).toBeGreaterThan(sent[1]!.id);
  });

  it('passes a live push of the current port to the client, and keeps the settings answer to itself', () => {
    const { win, pushes, seen } = withClient();
    const port = new FakePort();
    win.hand(port);
    const subId = (port.sent[1] as { id: number }).id;
    port.reply(push(subId));
    expect(pushes).toHaveLength(1);
    port.reply({ type: 'settings', id: port.loadId });
    expect(seen[seen.length - 1]).toEqual({ kind: 'connected' });
    expect(pushes).toHaveLength(1);
  });

  it('drops a push from a replaced port, and tells the client of the reset', () => {
    const { win, pushes } = withClient();
    const oldPort = new FakePort();
    win.hand(oldPort);
    const subId = (oldPort.sent[1] as { id: number }).id;
    const newPort = new FakePort();
    win.hand(newPort);
    expect(pushes).toEqual([{ kind: 'reset' }]);
    oldPort.reply(push(subId)); // the old port's handler was removed
    expect(pushes).toEqual([{ kind: 'reset' }]);
    expect((newPort.sent as { type: string }[]).map((m) => m.type)).toEqual(['settings-load', 'live-subscribe']);
  });

  it('detaches the client when stopped', () => {
    const { win, pushes, stop } = withClient();
    win.hand(new FakePort());
    stop();
    expect(pushes).toEqual([{ kind: 'reset' }]);
  });
});
