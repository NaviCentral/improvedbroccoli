import { describe, expect, it } from 'vitest';
import type { Timers } from './data-port';
import { applyEvent, holdEvent, liveView, NO_LIVE, type Held, type StateEvent } from './live-market-state';
import type { CoreToUi } from '@improvedbroccoli/protocol';
import { RequestClient, RequestFailed, type LiveEvent, type LiveListener, type LiveSpec } from './request-client';
import { SILENCE_MS, tickerBoxSpec, watchMarket, type WatchClient } from './watch-market';

type MarketReply = Extract<CoreToUi, { type: 'market' }>;

/** A client that records its subscriptions and its market requests, and can be told to push to the first and answer the second. */
class FakeClient implements WatchClient {
  readonly asks: { ticker: string; refresh: boolean; expect: string; resolve: (r: MarketReply) => void; reject: (e: unknown) => void }[] = [];
  request(draft: { type: 'market'; ticker: string; refresh: boolean }, expect: 'market'): Promise<MarketReply> {
    return new Promise<MarketReply>((resolve, reject) => {
      this.asks.push({ ticker: draft.ticker, refresh: draft.refresh, expect, resolve, reject });
    });
  }
  readonly subs: { spec: LiveSpec; listener: LiveListener; active: boolean }[] = [];
  live(spec: LiveSpec, listener: LiveListener): () => void {
    const sub = { spec, listener, active: true };
    this.subs.push(sub);
    return () => {
      sub.active = false;
    };
  }
  get active(): number {
    return this.subs.filter((s) => s.active).length;
  }
}

/** Timers run by hand. */
class FakeTimers implements Timers {
  now = 0;
  private nextHandle = 1;
  readonly pending = new Map<number, { at: number; fn: () => void }>();
  setTimeout(fn: () => void, ms: number): unknown {
    const h = this.nextHandle++;
    this.pending.set(h, { at: this.now + ms, fn });
    return h;
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }
  advance(ms: number): void {
    this.now += ms;
    for (const [h, t] of [...this.pending]) {
      if (t.at <= this.now && this.pending.delete(h)) t.fn();
    }
  }
}

const dataPush = (ticker: string): LiveEvent => ({
  kind: 'push',
  message: { type: 'live', id: 1, ticker, quote: { last: 4200, yesBid: null, yesAsk: null, volume: null, openInterest: null, ts: 1 } },
});

describe('watchMarket', () => {
  it('subscribes with the ticker box spec and starts the silence timer', () => {
    const client = new FakeClient();
    const timers = new FakeTimers();
    watchMarket(client, 'KXA-1', timers, () => undefined);
    expect(client.subs).toHaveLength(1);
    expect(client.subs[0]!.spec).toStrictEqual(tickerBoxSpec('KXA-1'));
    expect(client.subs[0]!.spec).toMatchObject({ book: true, bars: false, record: true });
    expect(timers.pending.size).toBe(1);
  });

  it('says silent once after the silence time, and passes events on', () => {
    const client = new FakeClient();
    const timers = new FakeTimers();
    const events: StateEvent[] = [];
    watchMarket(client, 'KXA-1', timers, (e) => events.push(e));
    client.subs[0]!.listener(dataPush('KXA-1'));
    timers.advance(SILENCE_MS - 1);
    expect(events.map((e) => e.kind)).toEqual(['push']);
    timers.advance(1);
    expect(events.map((e) => e.kind)).toEqual(['push', 'silent']);
    timers.advance(SILENCE_MS * 3);
    expect(events).toHaveLength(2);
  });

  it('starts the silence timer over on a reset, and only then', () => {
    const client = new FakeClient();
    const timers = new FakeTimers();
    const events: StateEvent[] = [];
    watchMarket(client, 'KXA-1', timers, (e) => events.push(e));
    timers.advance(SILENCE_MS - 1000);
    client.subs[0]!.listener(dataPush('KXA-1')); // not a reset: the timer is not touched
    timers.advance(1000);
    expect(events.map((e) => e.kind)).toEqual(['push', 'silent']);

    const t2 = new FakeTimers();
    const ev2: StateEvent[] = [];
    const c2 = new FakeClient();
    watchMarket(c2, 'KXA-1', t2, (e) => ev2.push(e));
    t2.advance(SILENCE_MS - 1000);
    c2.subs[0]!.listener({ kind: 'reset' });
    expect(t2.pending.size).toBe(1); // re-armed, not doubled
    t2.advance(SILENCE_MS - 1);
    expect(ev2.map((e) => e.kind)).toEqual(['reset']);
    t2.advance(1);
    expect(ev2.map((e) => e.kind)).toEqual(['reset', 'silent']);
  });

  it('leaves nothing after stop: the subscription ends, the timer is gone, later events are dropped', () => {
    const client = new FakeClient();
    const timers = new FakeTimers();
    const events: StateEvent[] = [];
    const stop = watchMarket(client, 'KXA-1', timers, (e) => events.push(e));
    stop();
    expect(client.active).toBe(0);
    expect(timers.pending.size).toBe(0);
    client.subs[0]!.listener(dataPush('KXA-1'));
    client.subs[0]!.listener({ kind: 'reset' }); // a reset after stop must not re-arm the timer either
    timers.advance(SILENCE_MS * 2);
    expect(events).toEqual([]);
    expect(timers.pending.size).toBe(0);
    stop(); // stopping twice is harmless
    expect(client.active).toBe(0);
  });

  it("subscribes and unsubscribes across a ticker change: the old watch ends, the new one starts, and the old one's late event is ignored", () => {
    const client = new FakeClient();
    const timers = new FakeTimers();
    let held: Held = { ticker: 'KXA-1', value: NO_LIVE };
    const watch = (ticker: string) => watchMarket(client, ticker, timers, (e) => (held = holdEvent(held, ticker, e)));
    const stopA = watch('KXA-1');
    stopA();
    held = { ticker: 'KXB-2', value: NO_LIVE };
    watch('KXB-2');
    expect(client.subs.map((s) => [s.spec.ticker, s.active])).toEqual([
      ['KXA-1', false],
      ['KXB-2', true],
    ]);
    client.subs[0]!.listener(dataPush('KXA-1')); // late, from the old ticker
    expect(held.value).toBe(NO_LIVE);
    client.subs[1]!.listener(dataPush('KXB-2'));
    expect(held.value.received).toBe(true);
  });

  it("even a late event the stop did not catch cannot change another ticker's state (the held state is for one ticker)", () => {
    const held: Held = { ticker: 'KXB-2', value: NO_LIVE };
    expect(holdEvent(held, 'KXA-1', dataPush('KXA-1'))).toBe(held);
  });

  it("survives StrictMode's subscribe, stop, subscribe: one live subscription and one timer remain", () => {
    const client = new FakeClient();
    const timers = new FakeTimers();
    const events: StateEvent[] = [];
    const stop1 = watchMarket(client, 'KXA-1', timers, (e) => events.push(e));
    stop1();
    watchMarket(client, 'KXA-1', timers, (e) => events.push(e));
    expect(client.subs).toHaveLength(2);
    expect(client.active).toBe(1);
    expect(timers.pending.size).toBe(1);
    client.subs[0]!.listener(dataPush('KXA-1')); // the first run's listener is dead
    client.subs[1]!.listener(dataPush('KXA-1'));
    expect(events).toHaveLength(1);
    timers.advance(SILENCE_MS);
    expect(events.map((e) => e.kind)).toEqual(['push', 'silent']);
  });

  it('with the core\'s empty first push, a mistyped ticker ends in the silence message (waiting, then silent)', () => {
    const client = new FakeClient();
    const timers = new FakeTimers();
    let state = NO_LIVE;
    watchMarket(client, 'KXNOPE-1', timers, (e) => (state = applyEvent(state, e)));
    client.subs[0]!.listener({
      kind: 'push',
      message: { type: 'live', id: 1, ticker: 'KXNOPE-1', quote: { last: null, yesBid: null, yesAsk: null, volume: null, openInterest: null, ts: null }, marketStatus: null, bar: null, recording: false },
    });
    expect(state.received).toBe(false);
    expect(state.silent).toBe(false);
    timers.advance(SILENCE_MS);
    expect(state.silent).toBe(true);
  });
});

const reply = (ticker: string, status: string, extra: Record<string, unknown> = {}): MarketReply =>
  ({ type: 'market', id: 1, refreshed: false, market: { ticker, status, result: null, stale: false, ...extra } }) as unknown as MarketReply;
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

describe('watchMarket asks the catalog', () => {
  it("sends one market request per watch, with a refresh (one Kalshi read, which also updates the core's catalog), and hands the reply on as a catalog event", async () => {
    const client = new FakeClient();
    const events: StateEvent[] = [];
    watchMarket(client, 'KXA-1', new FakeTimers(), (e) => events.push(e));
    expect(client.asks).toHaveLength(1);
    expect(client.asks[0]).toMatchObject({ ticker: 'KXA-1', refresh: true, expect: 'market' });
    client.subs[0]!.listener(dataPush('KXA-1')); // a push is not a reason to ask again
    expect(client.asks).toHaveLength(1);
    client.asks[0]!.resolve(reply('KXA-1', 'active'));
    await settle();
    expect(events.filter((e) => e.kind === 'catalog')).toEqual([{ kind: 'catalog', outcome: { kind: 'known', status: { status: 'active', result: null } } }]);
  });

  it('says unknown at once for a not-found refusal, and nothing for another failure', async () => {
    const client = new FakeClient();
    const events: StateEvent[] = [];
    watchMarket(client, 'KXNOPE-1', new FakeTimers(), (e) => events.push(e));
    client.asks[0]!.reject(new RequestFailed('refused', 'Kalshi has no such market or candles', 'not-found'));
    await settle();
    expect(events).toEqual([{ kind: 'catalog', outcome: { kind: 'unknown' } }]);

    const c2 = new FakeClient();
    const ev2: StateEvent[] = [];
    watchMarket(c2, 'KXA-1', new FakeTimers(), (e) => ev2.push(e));
    c2.asks[0]!.reject(new RequestFailed('timeout', 'The core did not answer.'));
    await settle();
    expect(ev2).toEqual([]);
  });

  it('asks again after a reset, when a port next speaks, and not before', async () => {
    const client = new FakeClient();
    watchMarket(client, 'KXA-1', new FakeTimers(), () => undefined);
    client.asks[0]!.reject(new RequestFailed('reset', 'The connection to the core was reset.'));
    client.subs[0]!.listener({ kind: 'reset' });
    await settle();
    expect(client.asks).toHaveLength(1); // no port to ask on yet
    client.subs[0]!.listener(dataPush('KXA-1')); // the new port's first push
    expect(client.asks).toHaveLength(2);
    client.subs[0]!.listener(dataPush('KXA-1'));
    expect(client.asks).toHaveLength(2);
  });

  it('asks again at the first sign of a port when the page had none at the start', async () => {
    const client = new FakeClient();
    watchMarket(client, 'KXA-1', new FakeTimers(), () => undefined);
    client.asks[0]!.reject(new RequestFailed('no-port', 'The core is not connected.'));
    await settle();
    client.subs[0]!.listener({ kind: 'refused', message: 'live data is not available' });
    expect(client.asks).toHaveLength(2);
  });

  it('asks nothing after stop, and a reply that comes after stop is dropped', async () => {
    const client = new FakeClient();
    const events: StateEvent[] = [];
    const stop = watchMarket(client, 'KXA-1', new FakeTimers(), (e) => events.push(e));
    stop();
    client.subs[0]!.listener({ kind: 'reset' });
    client.subs[0]!.listener(dataPush('KXA-1'));
    client.asks[0]!.resolve(reply('KXA-1', 'active'));
    await settle();
    expect(client.asks).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it('ignores the reply of an older request, and the late reply of an old ticker never reaches a new one', async () => {
    const client = new FakeClient();
    const events: StateEvent[] = [];
    watchMarket(client, 'KXA-1', new FakeTimers(), (e) => events.push(e));
    client.subs[0]!.listener({ kind: 'reset' });
    client.subs[0]!.listener(dataPush('KXA-1')); // second request
    client.asks[1]!.resolve(reply('KXA-1', 'closed'));
    client.asks[0]!.resolve(reply('KXA-1', 'active')); // the first, late
    await settle();
    expect(events.filter((e) => e.kind === 'catalog')).toEqual([{ kind: 'catalog', outcome: { kind: 'known', status: { status: 'closed', result: null } } }]);

    // Across a ticker change: the old watch is stopped, so its late reply is dropped; held state is for one ticker as well.
    const c2 = new FakeClient();
    let held: Held = { ticker: 'KXA-1', value: NO_LIVE };
    const stopA = watchMarket(c2, 'KXA-1', new FakeTimers(), (e) => (held = holdEvent(held, 'KXA-1', e)));
    stopA();
    held = { ticker: 'KXB-2', value: NO_LIVE };
    watchMarket(c2, 'KXB-2', new FakeTimers(), (e) => (held = holdEvent(held, 'KXB-2', e)));
    c2.asks[0]!.resolve(reply('KXA-1', 'active'));
    await settle();
    expect(held.value.catalog).toEqual({ kind: 'none' });
    c2.asks[1]!.resolve(reply('KXB-2', 'finalized', { result: 'yes' }));
    await settle();
    expect(held.value.catalog).toEqual({ kind: 'known', status: { status: 'finalized', result: 'yes' } });
  });
});

// ---- The whole page path: the real request client, a port that plays the core ------------------------------------------

/** The core's empty first push for a new subscription (all null, `marketStatus: null`), as the live hub sends it. */
const firstPush = (id: number, ticker: string) => ({
  type: 'live',
  id,
  ticker,
  quote: { last: null, yesBid: null, yesAsk: null, volume: null, openInterest: null, ts: null },
  marketStatus: null,
  bar: null,
  recording: false,
});
const dataPushMessage = (id: number, ticker: string) => ({
  type: 'live',
  id,
  ticker,
  quote: { last: 4200, yesBid: 4100, yesAsk: 4300, volume: null, openInterest: null, ts: 1_700_000_000 },
});
const catalogReply = (id: number, ticker: string, status: string) => ({
  type: 'market',
  id,
  refreshed: true,
  market: { ticker, status, result: null, stale: false },
});

describe('the ticker box path with the real request client', () => {
  const TICKER = 'KXSYNBUSY-TODAY-T50';
  const NOW = 1_700_000_005_000;
  function start() {
    const timers = new FakeTimers();
    const client = new RequestClient(timers);
    const sent: { type: string; id: number; refresh?: boolean }[] = [];
    const port = { postMessage: (m: unknown) => void sent.push(m as { type: string; id: number; refresh?: boolean }) };
    client.attach(port);
    let state = NO_LIVE;
    const stop = watchMarket(client, TICKER, timers, (e) => (state = applyEvent(state, e)));
    const markets = () => sent.filter((m) => m.type === 'market');
    const liveId = () => sent.find((m) => m.type === 'live-subscribe')!.id;
    return { timers, client, port, sent, markets, liveId, stop, state: () => state };
  }

  it("shows the catalog's status after the hub's all-null first push (marketStatus null does not hide it)", async () => {
    const t = start();
    expect(t.markets()).toHaveLength(1);
    t.client.receive(firstPush(t.liveId(), TICKER));
    expect(liveView(t.state(), true, NOW).status).toBe('—');
    t.client.receive(catalogReply(t.markets()[0]!.id, TICKER, 'active'));
    await settle();
    expect(liveView(t.state(), true, NOW).status).toBe('open');
    t.client.receive(dataPushMessage(t.liveId(), TICKER)); // prices, still no status in the push
    expect(liveView(t.state(), true, NOW).status).toBe('open');
  });

  it('asks again when the core was not ready for the catalog (a refusal), and shows the status once it answers', async () => {
    const t = start();
    t.client.receive(firstPush(t.liveId(), TICKER));
    t.client.receive(dataPushMessage(t.liveId(), TICKER));
    t.client.receive({ type: 'error', id: t.markets()[0]!.id, message: 'storage is not running' }); // the catalog was still starting
    await settle();
    expect(liveView(t.state(), true, NOW).status).toBe('—');
    t.timers.advance(2999);
    expect(t.markets()).toHaveLength(1); // not one tick before 3 s
    t.timers.advance(1);
    expect(t.markets()).toHaveLength(2);
    t.client.receive(catalogReply(t.markets()[1]!.id, TICKER, 'active'));
    await settle();
    expect(liveView(t.state(), true, NOW).status).toBe('open');
    t.timers.advance(3000 * 10);
    expect(t.markets()).toHaveLength(2); // an answer ends the asking
  });

  it('asks again 3 s after a timeout (not before), and gives up after 10 asks in all', async () => {
    const t = start();
    t.timers.advance(8000); // the client's own timeout: no answer
    await settle();
    t.timers.advance(2999);
    expect(t.markets()).toHaveLength(1); // no retry one tick before 3 s
    t.timers.advance(1);
    expect(t.markets()).toHaveLength(2);
    for (let n = 2; n < 10; n++) {
      expect(t.markets()).toHaveLength(n);
      t.timers.advance(8000);
      await settle();
      t.timers.advance(3000);
    }
    expect(t.markets()).toHaveLength(10);
    t.timers.advance(8000);
    await settle();
    t.timers.advance(3000 * 5);
    expect(t.markets()).toHaveLength(10);
    expect(t.markets().every((m) => m.refresh === true)).toBe(true);
  });

  it('stop ends the asking: a retry was waiting, and after stop no timer is pending and none fires', async () => {
    const s = start();
    s.client.receive({ type: 'error', id: s.markets()[0]!.id, message: 'the request failed' });
    await settle();
    expect(s.timers.pending.size).toBe(2); // the silence timer and the retry
    s.stop();
    expect(s.timers.pending.size).toBe(0);
    s.timers.advance(3000 * 3);
    expect(s.markets()).toHaveLength(1);
  });

  it("does not ask again after Kalshi's own 4xx (other than 429), and waits 3 s, then 6 s, after a 429", async () => {
    const t = start();
    t.client.receive({ type: 'error', id: t.markets()[0]!.id, message: 'Kalshi returned an error (403)' });
    await settle();
    t.timers.advance(3000 * 3);
    expect(t.markets()).toHaveLength(1);

    const r = start();
    r.client.receive({ type: 'error', id: r.markets()[0]!.id, message: 'Kalshi returned an error (429)' });
    await settle();
    r.timers.advance(2999);
    expect(r.markets()).toHaveLength(1);
    r.timers.advance(1);
    expect(r.markets()).toHaveLength(2);
    r.client.receive({ type: 'error', id: r.markets()[1]!.id, message: 'Kalshi returned an error (429)' });
    await settle();
    r.timers.advance(5999);
    expect(r.markets()).toHaveLength(2);
    r.timers.advance(1);
    expect(r.markets()).toHaveLength(3);
  });

  it('after a lost port and a new one (detach, reset, attach, first push), asks the catalog again and shows its status', async () => {
    const t = start();
    t.client.receive(firstPush(t.liveId(), TICKER));
    t.client.receive(catalogReply(t.markets()[0]!.id, TICKER, 'active'));
    await settle();
    expect(liveView(t.state(), true, NOW).status).toBe('open');
    t.client.detach(); // the listener hears the reset: everything, the catalog's answer too, is cleared
    await settle();
    expect(t.state()).toEqual(NO_LIVE);
    expect(liveView(t.state(), true, NOW).status).toBe('—');
    expect(t.markets()).toHaveLength(1); // no port to ask on yet
    t.client.attach(t.port); // the live subscription is sent again on it
    expect(t.sent.filter((m) => m.type === 'live-subscribe')).toHaveLength(2);
    expect(t.markets()).toHaveLength(1);
    t.client.receive(firstPush(t.liveId(), TICKER)); // the new port's first push is its first sign of life
    expect(t.markets()).toHaveLength(2);
    expect(t.markets()[1]!.refresh).toBe(true);
    t.client.receive(catalogReply(t.markets()[1]!.id, TICKER, 'closed'));
    await settle();
    expect(liveView(t.state(), true, NOW).status).toBe('closed, awaiting settlement');
  });

  it('does not ask again for a ticker Kalshi does not know, or for a reply of the wrong kind', async () => {
    const t = start();
    t.client.receive({ type: 'error', id: t.markets()[0]!.id, message: 'Kalshi has no such market or candles', code: 'not-found' });
    await settle();
    expect(t.state().catalog).toEqual({ kind: 'unknown' });
    t.timers.advance(3000 * 3);
    expect(t.markets()).toHaveLength(1);

    const u = start();
    u.client.receive({ type: 'candles', id: u.markets()[0]!.id, ticker: TICKER, periodMinutes: 60, bars: [] });
    await settle();
    u.timers.advance(3000 * 3);
    expect(u.markets()).toHaveLength(1);
  });
});
