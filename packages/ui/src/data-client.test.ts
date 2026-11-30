import { describe, expect, it } from 'vitest';
import { createDataClient, HOLD_MS, isCancelled, RequestCancelled, WAIT_MS, type ChannelWatch, type DataClient, type DataRequests } from './data-client';
import { DATA_PORT_MESSAGE, watchDataPort, type ChannelStatus, type PortLike, type PortMessageEvent, type Timers } from './data-port';
import { REQUEST_TIMEOUT_MS, RequestClient, RequestFailed } from './request-client';

/** A request client that records each request and lets the test answer it. */
class FakeRequests implements DataRequests {
  calls: { draft: Record<string, unknown>; expect: string; waitMs: number | undefined; signal: AbortSignal | undefined; resolve: (r: unknown) => void; reject: (e: unknown) => void }[] = [];
  events: unknown[] = [];
  payoffs: unknown[] = [];
  request = ((draft: Record<string, unknown>, expect: string, waitMs?: number, signal?: AbortSignal) =>
    new Promise((resolve, reject) => {
      this.calls.push({ draft, expect, waitMs, signal, resolve, reject });
    })) as unknown as DataRequests['request'];
  eventLive: DataRequests['eventLive'] = (spec, listener) => {
    this.events.push({ spec, listener });
    return () => {};
  };
  payoffLive: DataRequests['payoffLive'] = (spec, listener) => {
    this.payoffs.push({ spec, listener });
    return { setLegs: () => {}, setPresets: () => {}, close: () => {} };
  };
}

/** The channel's status, set by the test; every set tells the listeners, as `channel.ts` does for status and feed changes alike. */
class FakeChannel implements ChannelWatch {
  status: ChannelStatus = { kind: 'waiting' };
  private readonly listeners = new Set<() => void>();
  snapshot = (): ChannelStatus => this.status;
  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  set(kind: ChannelStatus['kind']): void {
    this.status = kind === 'error' ? { kind, message: 'x' } : ({ kind } as ChannelStatus);
    for (const l of [...this.listeners]) l();
  }
}

/** Timers the test fires by hand; `pending` lists the ones neither fired nor cleared. */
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

function setup(start: ChannelStatus['kind'] = 'connected') {
  const requests = new FakeRequests();
  const channel = new FakeChannel();
  const timers = new FakeTimers();
  channel.status = start === 'error' ? { kind: 'error', message: 'x' } : ({ kind: start } as ChannelStatus);
  const data = createDataClient(requests, channel, timers);
  return { requests, channel, timers, data };
}

describe('sending', () => {
  it('sends at once while the channel is connected, with the expected reply type and its wait, and maps the reply', async () => {
    const { requests, data } = setup();
    const p = data.followedLoad();
    expect(requests.calls).toHaveLength(1);
    expect(requests.calls[0]).toMatchObject({ draft: { type: 'followed-load' }, expect: 'followed', waitMs: WAIT_MS.store });
    requests.calls[0]!.resolve({ type: 'followed', id: 1, series: [], limit: 20 });
    await expect(p.promise).resolves.toStrictEqual({ series: [], limit: 20 });
  });

  it('holds a request made before the core answered, and sends it, in order, at the next connected', async () => {
    const { requests, channel, data } = setup('waiting');
    const a = data.followedLoad();
    const b = data.loadSettings();
    channel.set('no-answer');
    expect(requests.calls).toHaveLength(0);
    channel.set('connected');
    expect(requests.calls.map((c) => c.draft.type)).toEqual(['followed-load', 'settings-load']);
    requests.calls[1]!.resolve({ type: 'settings', id: 2, settings: { a: 1 } });
    requests.calls[0]!.resolve({ type: 'followed', id: 1, series: [], limit: 20 });
    await expect(a.promise).resolves.toMatchObject({ limit: 20 });
    await expect(b.promise).resolves.toStrictEqual({ settings: { a: 1 } });
  });

  it('sends a request at once while the channel says error: the port is attached and the core answered, with an error', () => {
    const { requests, timers, data } = setup('error');
    data.followedLoad();
    expect(requests.calls).toHaveLength(1);
    expect(timers.pending.size).toBe(0);
  });

  it('sends held requests, in the order made, at the move into error', () => {
    const { requests, channel, timers, data } = setup('waiting');
    data.followedLoad();
    data.loadSettings();
    expect(requests.calls).toHaveLength(0);
    channel.set('error');
    expect(requests.calls.map((c) => c.draft.type)).toEqual(['followed-load', 'settings-load']);
    expect(timers.pending.size).toBe(0);
  });

  it('holds a request while the channel says waiting or no-answer', () => {
    const { requests, channel, data } = setup('waiting');
    data.followedLoad();
    channel.set('no-answer');
    data.loadSettings();
    expect(requests.calls).toHaveLength(0);
  });

  it('a held request is sent once, however many changes the channel tells while connected', () => {
    const { requests, channel, data } = setup('waiting');
    data.followedLoad();
    channel.set('connected');
    channel.set('connected'); // a feed change tells the listeners again with the same status
    expect(requests.calls).toHaveLength(1);
  });

  it("passes the request client's failure on unchanged", async () => {
    const { requests, data } = setup();
    const p = data.followedSet('KXA', true);
    const failure = new RequestFailed('refused', 'the limit is reached');
    requests.calls[0]!.reject(failure);
    await expect(p.promise).rejects.toBe(failure);
  });

  it('a request client that throws fails the request instead of throwing at the caller', async () => {
    const { requests, data } = setup();
    const boom = new Error('boom');
    requests.request = (() => {
      throw boom;
    }) as unknown as DataRequests['request'];
    const p = data.followedLoad();
    await expect(p.promise).rejects.toBe(boom);
  });
});

describe('holding is capped', () => {
  it('a request held for HOLD_MS fails with no-port, and is not sent at a later connected', async () => {
    const { requests, channel, timers, data } = setup('waiting');
    expect(HOLD_MS).toBe(30_000);
    const p = data.followedLoad();
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([HOLD_MS]);
    timers.fireAll();
    await expect(p.promise).rejects.toMatchObject({ name: 'RequestFailed', reason: 'no-port', message: 'The core is not connected.' });
    channel.set('connected');
    expect(requests.calls).toHaveLength(0);
  });

  it('only the request held too long fails: one made later is still held and sent', async () => {
    const { requests, channel, timers, data } = setup('waiting');
    const a = data.followedLoad();
    timers.fireAll();
    const b = data.loadSettings();
    channel.set('connected');
    await expect(a.promise).rejects.toBeInstanceOf(RequestFailed);
    expect(requests.calls.map((c) => c.draft.type)).toEqual(['settings-load']);
    requests.calls[0]!.resolve({ type: 'settings', id: 1, settings: { a: 1 } });
    await expect(b.promise).resolves.toStrictEqual({ settings: { a: 1 } });
  });

  it('sending a held request clears its hold timer, so no late failure follows', async () => {
    const { requests, channel, timers, data } = setup('waiting');
    const p = data.followedLoad();
    expect(timers.pending.size).toBe(1);
    channel.set('connected');
    expect(timers.pending.size).toBe(0);
    timers.fireAll();
    requests.calls[0]!.resolve({ type: 'followed', id: 1, series: [], limit: 20 });
    await expect(p.promise).resolves.toMatchObject({ limit: 20 });
  });

  it('cancelling a held request clears its hold timer, so it stays cancelled and not failed', async () => {
    const { timers, data } = setup('waiting');
    const p = data.followedLoad();
    expect(timers.pending.size).toBe(1);
    p.cancel();
    expect(timers.pending.size).toBe(0);
    timers.fireAll();
    await expect(p.promise).rejects.toBeInstanceOf(RequestCancelled);
  });

  it("a request's own wait starts when it is sent: the request client gets its full wait after the hold", () => {
    const { requests, channel, data } = setup('waiting');
    data.trackRecord('KXA');
    channel.set('connected');
    expect(requests.calls[0]!.waitMs).toBe(WAIT_MS.long);
  });
});

describe('cancel', () => {
  it('ends a held request in the page: it rejects as cancelled and is never sent', async () => {
    const { requests, channel, data } = setup('waiting');
    const p = data.trackRecord('KXA');
    p.cancel();
    p.cancel();
    await expect(p.promise).rejects.toBeInstanceOf(RequestCancelled);
    channel.set('connected');
    expect(requests.calls).toHaveLength(0);
  });

  it('ends a sent request: it rejects as cancelled, and the reply that comes later is dropped', async () => {
    const { requests, data } = setup();
    const p = data.getMarket('KXA-1', false);
    p.cancel();
    requests.calls[0]!.resolve({ type: 'market', id: 1, market: {}, refreshed: false });
    const err = await p.promise.catch((e: unknown) => e);
    expect(isCancelled(err)).toBe(true);
  });

  it('after the answer, cancel changes nothing', async () => {
    const { requests, data } = setup();
    const p = data.setFairMethod('KXEV-1', 'power');
    requests.calls[0]!.resolve({ type: 'probabilities-saved', id: 1 });
    await expect(p.promise).resolves.toBeUndefined();
    p.cancel();
    await expect(p.promise).resolves.toBeUndefined();
  });

  it('a cancelled read that was sent aborts its signal, so the request client tells the core', async () => {
    const { requests, data } = setup();
    const p = data.trackRecord('KXA');
    expect(requests.calls[0]!.signal?.aborted).toBe(false);
    p.cancel();
    await expect(p.promise).rejects.toBeInstanceOf(RequestCancelled);
    expect(requests.calls[0]!.signal?.aborted).toBe(true);
  });

  it('a cancel after the answer aborts nothing', async () => {
    const { requests, data } = setup();
    const p = data.getMarket('KXA-1', false);
    requests.calls[0]!.resolve({ type: 'market', id: 1, market: {}, refreshed: false });
    await p.promise;
    p.cancel();
    expect(requests.calls[0]!.signal?.aborted).toBe(false);
  });

  it('every read is sent with a signal and every write without one, so a write the core has begun is finished there', () => {
    const { requests, data } = setup();
    const reads = [
      data.getMarket('KXA-1', true),
      data.getNextEvents('KXA', null, null, 3),
      data.getEventHistory('KXA', 'KXA-1', 60, 0, 100),
      data.refreshValue('KXA-1'),
      data.trackRecord('KXA'),
      data.followedLoad(),
      data.loadSettings(),
    ];
    const writes = [
      data.followedSet('KXA', true),
      data.setOwnerProbabilities('KXA-1', []),
      data.setFairMethod('KXA-1', 'power'),
      data.saveSettings({} as never),
    ];
    const calls = requests.calls;
    expect(calls.slice(0, reads.length).map((c) => [c.draft.type, c.signal instanceof AbortSignal])).toEqual(
      ['market', 'next-events', 'event-history', 'value-refresh', 'track-record', 'followed-load', 'settings-load'].map((t) => [t, true]),
    );
    expect(calls.slice(reads.length).map((c) => [c.draft.type, c.signal])).toEqual(
      ['followed-set', 'probabilities-set', 'probabilities-method', 'settings-save'].map((t) => [t, undefined]),
    );
    for (const w of writes) w.cancel();
    for (const r of reads) r.cancel();
    expect(calls.slice(0, reads.length).every((c) => c.signal?.aborted === true)).toBe(true);
    for (const p of [...reads, ...writes]) p.promise.catch(() => {});
  });

  it('isCancelled is true only for a cancel', () => {
    expect(isCancelled(new RequestCancelled())).toBe(true);
    expect(isCancelled(new RequestFailed('timeout', 'x'))).toBe(false);
    expect(isCancelled(new Error('x'))).toBe(false);
  });
});

describe('waits', () => {
  it('waits by the kind of read: the store, one Kalshi read, or several one after the other', () => {
    const { requests, data } = setup();
    data.getMarket('KXA-1', false);
    data.getMarket('KXA-1', true);
    data.getNextEvents('KXA', null, null, 3);
    data.getEventHistory('KXA', 'KXA-1', 60, 0, 100);
    data.refreshValue('KXA-1');
    data.trackRecord('KXA');
    data.followedLoad();
    data.followedSet('KXA', false);
    data.setOwnerProbabilities('KXA-1', []);
    data.setFairMethod('KXA-1', 'power');
    data.loadSettings();
    expect(requests.calls.map((c) => [c.draft.type, c.waitMs])).toEqual([
      ['market', WAIT_MS.kalshi], // a catalog miss reads Kalshi even without a refresh
      ['market', WAIT_MS.kalshi],
      ['next-events', WAIT_MS.kalshi],
      ['event-history', WAIT_MS.long],
      ['value-refresh', WAIT_MS.kalshi],
      ['track-record', WAIT_MS.long],
      ['followed-load', WAIT_MS.store],
      ['followed-set', WAIT_MS.store],
      ['probabilities-set', WAIT_MS.store],
      ['probabilities-method', WAIT_MS.store],
      ['settings-load', WAIT_MS.store],
    ]);
  });

  it('the store wait is the request client default, a Kalshi read 90 s (one read can take about 82 s), the long reads three minutes', () => {
    expect(WAIT_MS).toStrictEqual({ store: REQUEST_TIMEOUT_MS, kalshi: 90_000, long: 180_000 });
  });
});

describe('the requests and their replies', () => {
  it('sends each request with the fields given', () => {
    const { requests, data } = setup();
    data.getNextEvents('KXA', 'KXA-1', 1700, 2);
    data.getEventHistory('KXA', 'KXA-1', 60, 10, 20);
    data.setOwnerProbabilities('KXA-1', [{ ticker: 'KXA-1-X', value: 500 }] as never);
    expect(requests.calls.map((c) => c.draft)).toStrictEqual([
      { type: 'next-events', seriesTicker: 'KXA', excludeEventTicker: 'KXA-1', afterTs: 1700, limit: 2 },
      { type: 'event-history', seriesTicker: 'KXA', eventTicker: 'KXA-1', periodMinutes: 60, fromTs: 10, toTs: 20 },
      { type: 'probabilities-set', eventTicker: 'KXA-1', values: [{ ticker: 'KXA-1-X', value: 500 }] },
    ]);
    expect(requests.calls.map((c) => c.expect)).toEqual(['next-events-result', 'event-history-result', 'probabilities-saved']);
  });

  it("keeps the reply's fields and its notice, and leaves the notice out when there is none", async () => {
    const { requests, data } = setup();
    const f = data.followedLoad();
    const s = data.loadSettings();
    const w = data.loadSettings();
    requests.calls[0]!.resolve({ type: 'followed', id: 1, series: [{ seriesTicker: 'KXA' }], limit: 20, notice: 'started-empty', extra: 1 });
    requests.calls[1]!.resolve({ type: 'settings', id: 2, settings: { a: 1 } });
    requests.calls[2]!.resolve({ type: 'settings', id: 3, settings: { b: 2 }, notice: 'restored-from-backup' });
    await expect(f.promise).resolves.toStrictEqual({ series: [{ seriesTicker: 'KXA' }], limit: 20, notice: 'started-empty' });
    await expect(s.promise).resolves.toStrictEqual({ settings: { a: 1 } });
    await expect(w.promise).resolves.toStrictEqual({ settings: { b: 2 }, notice: 'restored-from-backup' });
  });

  it('gives the track record its fields, and the value refresh how each read ended', async () => {
    const { requests, data } = setup();
    const t = data.trackRecord('KXA');
    const v = data.refreshValue('KXA-1');
    const e = data.getNextEvents('KXA', null, null, 3);
    requests.calls[0]!.resolve({ type: 'track-record-result', id: 1, seriesTicker: 'KXA', snapshots: [], truncated: true, skipped: 2, outcomes: [], outcomesRead: 'partial' });
    requests.calls[1]!.resolve({ type: 'value-refreshed', id: 2, portfolio: 'read', positions: 'failed' });
    requests.calls[2]!.resolve({ type: 'next-events-result', id: 3, seriesTicker: 'KXA', events: [], skipped: 1 });
    await expect(t.promise).resolves.toStrictEqual({ seriesTicker: 'KXA', snapshots: [], truncated: true, outcomes: [], outcomesRead: 'partial', skipped: 2 });
    await expect(v.promise).resolves.toStrictEqual({ portfolio: 'read', positions: 'failed' });
    await expect(e.promise).resolves.toStrictEqual({ events: [], skipped: 1 });
  });

  it('passes the live subscriptions to the request client as they are', () => {
    const { requests, data } = setup('waiting');
    const listener = () => {};
    data.liveEvent({ eventTicker: 'KXEV-1', record: false }, listener);
    data.livePayoff({ eventTicker: 'KXEV-1', legs: [], presets: [] }, listener);
    expect(requests.events).toStrictEqual([{ spec: { eventTicker: 'KXEV-1', record: false }, listener }]);
    expect(requests.payoffs).toStrictEqual([{ spec: { eventTicker: 'KXEV-1', legs: [], presets: [] }, listener }]);
  });
});

describe('onCoreReset', () => {
  it('is not told at the first port, and is told at each move into waiting from another status', () => {
    const { channel, data } = setup('waiting');
    let told = 0;
    data.onCoreReset(() => told++);
    channel.set('waiting'); // the first port's own waiting repeats the snapshot
    expect(told).toBe(0);
    channel.set('connected');
    expect(told).toBe(0);
    channel.set('connected'); // a feed change
    expect(told).toBe(0);
    channel.set('waiting'); // a new port
    expect(told).toBe(1);
    channel.set('waiting');
    expect(told).toBe(1);
    channel.set('connected');
    expect(told).toBe(1);
  });

  it('is told at no-answer to waiting and at error to waiting', () => {
    const { channel, data } = setup('waiting');
    let told = 0;
    data.onCoreReset(() => told++);
    channel.set('no-answer');
    expect(told).toBe(0);
    channel.set('waiting');
    expect(told).toBe(1);
    channel.set('error');
    expect(told).toBe(1);
    channel.set('waiting');
    expect(told).toBe(2);
  });

  it('counts a connection that was there when the client was made as an earlier port', () => {
    const { channel, data } = setup('connected');
    let told = 0;
    data.onCoreReset(() => told++);
    channel.set('waiting');
    expect(told).toBe(1);
    channel.set('connected');
    expect(told).toBe(1);
  });

  it('holds a request a listener makes, and sends it once the new core has answered; a listener that throws keeps no other from hearing', () => {
    const { requests, channel, data } = setup('connected');
    const order: string[] = [];
    data.onCoreReset(() => {
      order.push('first');
      data.followedLoad();
      throw new Error('boom');
    });
    data.onCoreReset(() => order.push('second'));
    channel.set('waiting');
    expect(order).toEqual(['first', 'second']);
    expect(requests.calls).toHaveLength(0);
    channel.set('connected');
    expect(requests.calls.map((c) => c.draft.type)).toEqual(['followed-load']);
  });

  it('stops telling a listener that stopped listening', () => {
    const { channel, data } = setup('connected');
    let told = 0;
    const stop = data.onCoreReset(() => told++);
    stop();
    stop();
    channel.set('waiting');
    channel.set('connected');
    expect(told).toBe(0);
  });
});

describe('with the real data port and request client', () => {
  class Port implements PortLike {
    sent: { type: string; id: number }[] = [];
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage(message: unknown): void {
      this.sent.push(message as { type: string; id: number });
    }
    close(): void {}
    reply(data: unknown): void {
      this.onmessage?.({ data });
    }
  }

  it('holds the request a subscription makes when it hears reset on a port replacement, and sends it on the new port only after its settings answer', async () => {
    const listeners = new Set<(e: PortMessageEvent) => void>();
    const win = {
      addEventListener: (_t: 'message', l: (e: PortMessageEvent) => void): void => {
        listeners.add(l);
      },
      removeEventListener: (_t: 'message', l: (e: PortMessageEvent) => void): void => {
        listeners.delete(l);
      },
    };
    const hand = (port: Port): void => {
      for (const l of [...listeners]) l({ data: DATA_PORT_MESSAGE, source: win, ports: [port] });
    };
    const timers = new FakeTimers();
    const client = new RequestClient(timers);
    // The channel's status in a variable, as channel.ts keeps it; each change tells the listeners.
    let status: ChannelStatus = { kind: 'waiting' };
    const statusListeners = new Set<() => void>();
    const channel: ChannelWatch = {
      snapshot: () => status,
      subscribe: (l) => {
        statusListeners.add(l);
        return () => statusListeners.delete(l);
      },
    };
    const data: DataClient = createDataClient(client, channel, timers);
    watchDataPort(
      win,
      (s) => {
        status = s;
        for (const l of [...statusListeners]) l();
      },
      timers,
      () => {},
      client,
    );

    const order: string[] = [];
    const made: ReturnType<DataClient['followedLoad']>[] = [];
    data.onCoreReset(() => order.push('onCoreReset'));
    data.liveEvent({ eventTicker: 'KXEV-1', record: false }, (e) => {
      if (e.kind !== 'reset') return;
      order.push('subscription reset');
      made.push(data.followedLoad());
    });

    const first = new Port();
    hand(first);
    first.reply({ type: 'settings', id: first.sent[0]!.id, settings: {} });
    expect(status).toEqual({ kind: 'connected' });
    expect(order).toEqual([]);

    const second = new Port();
    hand(second);
    expect(order).toEqual(['onCoreReset', 'subscription reset']);
    expect(made).toHaveLength(1);
    // Held, not failed with no-port, and not sent on the new port before the core has answered its settings-load.
    expect(second.sent.map((m) => m.type)).toEqual(['settings-load', 'event-subscribe']);
    let failed: unknown = null;
    made[0]!.promise.catch((e: unknown) => {
      failed = e;
    });
    await Promise.resolve();
    expect(failed).toBeNull();

    second.reply({ type: 'settings', id: second.sent[0]!.id, settings: {} });
    expect(second.sent.map((m) => m.type)).toEqual(['settings-load', 'event-subscribe', 'followed-load']);
    second.reply({ type: 'followed', id: second.sent[2]!.id, series: [], limit: 20 });
    await expect(made[0]!.promise).resolves.toStrictEqual({ series: [], limit: 20 });
    expect(order).toEqual(['onCoreReset', 'subscription reset']);
  });

  it("a cancelled read puts a cancel for its id on the port; a cancelled write puts nothing", async () => {
    const timers = new FakeTimers();
    const client = new RequestClient(timers);
    const port = new Port();
    client.attach(port);
    const data = createDataClient(client, { snapshot: () => ({ kind: 'connected' }), subscribe: () => () => {} }, timers);
    const read = data.trackRecord('KXA');
    const write = data.followedSet('KXA', true);
    const [readMsg, writeMsg] = port.sent;
    expect([readMsg!.type, writeMsg!.type]).toEqual(['track-record', 'followed-set']);
    read.cancel();
    write.cancel();
    await expect(read.promise).rejects.toBeInstanceOf(RequestCancelled);
    await expect(write.promise).rejects.toBeInstanceOf(RequestCancelled);
    expect(port.sent.slice(2)).toStrictEqual([{ type: 'cancel', id: readMsg!.id }]);
    expect(client.inFlight).toBe(1); // the write's answer is still waited for by the request client, and dropped when it comes
  });
});

describe('the chart reads', () => {
  it('getCandles sends the candles request, waits as a Kalshi read, is sent with a signal, and answers the bars', async () => {
    const { requests, data } = setup();
    const p = data.getCandles('KXA-1', 5, 100, 200);
    expect(requests.calls[0]).toMatchObject({
      draft: { type: 'candles', ticker: 'KXA-1', periodMinutes: 5, fromTs: 100, toTs: 200 },
      expect: 'candles',
      waitMs: WAIT_MS.kalshi,
    });
    expect(requests.calls[0]!.signal).toBeInstanceOf(AbortSignal);
    const bars = [{ time: 120 }];
    requests.calls[0]!.resolve({ type: 'candles', id: 1, ticker: 'KXA-1', periodMinutes: 5, bars });
    await expect(p.promise).resolves.toBe(bars);
  });

  it('getOwnerFills sends the fills request, waits as a store read, is sent with a signal, and answers the fills', async () => {
    const { requests, data } = setup();
    const p = data.getOwnerFills('KXA-1', 500);
    expect(requests.calls[0]).toMatchObject({ draft: { type: 'fills', ticker: 'KXA-1', fromTs: 500 }, expect: 'fills-result', waitMs: WAIT_MS.store });
    expect(requests.calls[0]!.signal).toBeInstanceOf(AbortSignal);
    const fills = [{ ts: 600, side: 'yes', action: 'buy', price: 4500, count: 100 }];
    requests.calls[0]!.resolve({ type: 'fills-result', id: 1, ticker: 'KXA-1', fills });
    await expect(p.promise).resolves.toBe(fills);
  });

  it('both are held until the channel is connected, and sent in the order made', () => {
    const { requests, channel, data } = setup('waiting');
    data.getCandles('KXA-1', 60, 1, 2);
    data.getOwnerFills('KXA-1', 1);
    expect(requests.calls).toHaveLength(0);
    channel.set('connected');
    expect(requests.calls.map((c) => c.draft.type)).toEqual(['candles', 'fills']);
  });

  it('a cancelled read rejects as cancelled and aborts its signal', async () => {
    const { requests, data } = setup();
    const p = data.getCandles('KXA-1', 1, 1, 2);
    p.cancel();
    await expect(p.promise).rejects.toBeInstanceOf(RequestCancelled);
    expect(requests.calls[0]!.signal?.aborted).toBe(true);
  });
});

describe('the workspace', () => {
  const ws = { version: 1 as const, tabs: [{ eventTicker: 'KXA-26', selectedMarket: null, view: 'yes' as const, interval: 15 as const }], active: 0 };

  it('getWorkspace sends workspace-load as a store read and answers the workspace, with the notice only when there is one', async () => {
    const { requests, data } = setup();
    const p = data.getWorkspace();
    expect(requests.calls[0]).toMatchObject({ draft: { type: 'workspace-load' }, expect: 'workspace', waitMs: WAIT_MS.store });
    requests.calls[0]!.resolve({ type: 'workspace', id: 1, workspace: ws });
    await expect(p.promise).resolves.toStrictEqual({ workspace: ws });
    const q = data.getWorkspace();
    requests.calls[1]!.resolve({ type: 'workspace', id: 2, workspace: null, notice: 'started-empty' });
    await expect(q.promise).resolves.toStrictEqual({ workspace: null, notice: 'started-empty' });
  });

  it('saveWorkspace sends the workspace whole as a write (no signal) and resolves when saved', async () => {
    const { requests, data } = setup();
    const p = data.saveWorkspace(ws);
    expect(requests.calls[0]).toMatchObject({ draft: { type: 'workspace-save', workspace: ws }, expect: 'workspace-saved', waitMs: WAIT_MS.store });
    expect(requests.calls[0]!.signal).toBeUndefined();
    requests.calls[0]!.resolve({ type: 'workspace-saved', id: 1 });
    await expect(p.promise).resolves.toBeUndefined();
  });
});

describe('the perp reads', () => {
  const market = { ticker: 'KXBTCPERP', title: 'Bitcoin' };
  const funding = { rate: '0.0001', nextFundingTimeMs: 1, markPrice: null };

  it('each sends its request, waits as a Kalshi read, is sent with a signal, and answers what the perp tab reads', async () => {
    const { requests, data } = setup();
    const m = data.getPerpMarket('KXBTCPERP');
    const c = data.getPerpCandles('KXBTCPERP', 240, 100, 200);
    const b = data.getPerpBook('KXBTCPERP');
    expect(requests.calls.map((x) => [x.draft, x.expect, x.waitMs])).toStrictEqual([
      [{ type: 'perp-market', ticker: 'KXBTCPERP' }, 'perp-market-result', WAIT_MS.kalshi],
      [{ type: 'perp-candles', ticker: 'KXBTCPERP', periodMinutes: 240, fromTs: 100, toTs: 200 }, 'perp-candles-result', WAIT_MS.kalshi],
      [{ type: 'perp-book', ticker: 'KXBTCPERP' }, 'perp-book-result', WAIT_MS.kalshi],
    ]);
    expect(requests.calls.every((x) => x.signal instanceof AbortSignal)).toBe(true);
    const bars = [{ startMs: 0 }];
    const book = { bids: [[1, 2]], asks: [] };
    requests.calls[0]!.resolve({ type: 'perp-market-result', id: 1, market, funding, error: null });
    requests.calls[1]!.resolve({ type: 'perp-candles-result', id: 2, bars, error: null });
    requests.calls[2]!.resolve({ type: 'perp-book-result', id: 3, book, error: null });
    await expect(m.promise).resolves.toStrictEqual({ market, funding });
    await expect(c.promise).resolves.toBe(bars);
    await expect(b.promise).resolves.toBe(book);
  });

  it("rejects on the reply's error with its fixed phrase; the market read answers no such perp as no market", async () => {
    const { requests, data } = setup();
    const m = data.getPerpMarket('KXBTCPERP');
    const gone = data.getPerpMarket('KXNOPE');
    const c = data.getPerpCandles('KXBTCPERP', 1, 1, 2);
    const b = data.getPerpBook('KXBTCPERP');
    requests.calls[0]!.resolve({ type: 'perp-market-result', id: 1, market: null, funding: null, error: "Kalshi's perp read failed" });
    requests.calls[1]!.resolve({ type: 'perp-market-result', id: 2, market: null, funding: null, error: 'no such perp' });
    requests.calls[2]!.resolve({ type: 'perp-candles-result', id: 3, bars: null, error: 'that range holds too many bars' });
    requests.calls[3]!.resolve({ type: 'perp-book-result', id: 4, book: null, error: 'the read was refused' });
    await expect(m.promise).rejects.toMatchObject({ reason: 'refused', message: "Kalshi's perp read failed" });
    await expect(gone.promise).resolves.toStrictEqual({ market: null, funding: null });
    await expect(c.promise).rejects.toMatchObject({ reason: 'refused', message: 'that range holds too many bars' });
    await expect(b.promise).rejects.toMatchObject({ reason: 'refused', message: 'the read was refused' });
  });

  it('a reply with neither a value nor a phrase is unexpected', async () => {
    const { requests, data } = setup();
    const b = data.getPerpBook('KXBTCPERP');
    requests.calls[0]!.resolve({ type: 'perp-book-result', id: 1, book: null, error: null });
    await expect(b.promise).rejects.toMatchObject({ reason: 'unexpected' });
  });
});
