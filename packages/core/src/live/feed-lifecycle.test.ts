import { describe, expect, it, vi } from 'vitest';
import { make, server, signer, sleep, until, useFeedServer } from './feed-test-support';

useFeedServer();

describe('lifecycle messages for watched events', () => {
  /** Sends a message on the lifecycle subscription, as Kalshi would (the fake has no helper for an event's fee update). */
  function sendOnLifecycle(body: Record<string, unknown>): void {
    const conns = (server as unknown as { conns: Set<{ socket: { send(s: string): void }; subs: Map<number, { sid: number; channel: string }> }> }).conns;
    for (const c of conns) for (const s of c.subs.values()) if (s.channel === 'market_lifecycle_v2') c.socket.send(JSON.stringify({ ...body, sid: s.sid }));
  }

  it("passes a new market and a fee update for a watched event, and drops other events' and unwatched markets' messages", async () => {
    const { f, data } = make();
    f.setKey(signer());
    f.watchEvent('E1');
    await until(() => 'market_lifecycle_v2' in server.subscriptions(), 'the lifecycle subscription');
    server.pushLifecycle('NEW2', 'created', { additional_metadata: { event_ticker: 'E2' } }); // another event
    server.pushLifecycle('NEW1', 'created', { additional_metadata: { event_ticker: 'E1', floor_strike: 10 } });
    server.pushLifecycle('NEW1', 'close_date_updated', { close_ts: 1 }); // the event's market, which nobody watches itself
    sendOnLifecycle({ type: 'event_fee_update', msg: { event_ticker: 'E2', fee_type_override: 'flat', fee_multiplier_override: 1 } });
    sendOnLifecycle({ type: 'event_fee_update', msg: { event_ticker: 'E1', fee_type_override: null, fee_multiplier_override: null } });
    await until(() => data.length >= 2, 'two messages');
    await sleep(60);
    expect(data).toMatchObject([
      { kind: 'lifecycle', ticker: 'NEW1', event: 'created', eventTicker: 'E1', strikes: { floorStrike: '10' } },
      { kind: 'fee-update', eventTicker: 'E1', feeTypeOverride: null, feeMultiplierOverride: null },
    ]);
    expect(data).toHaveLength(2);
    expect(f.stats().received['fee-update']).toBe(2); // both read; one dropped by the filter
    expect(f.stats().bad).toBe(0);
  });

  it('counts a gap in the lifecycle sequence and says so once per gap, without touching the trade signal or the data', async () => {
    const missedLifecycle: number[] = [];
    const { f, data, missedTrades } = make({ onMissedLifecycle: () => missedLifecycle.push(1) });
    f.setKey(signer());
    f.watchEvent('E1');
    await until(() => 'market_lifecycle_v2' in server.subscriptions(), 'the lifecycle subscription');
    server.pushLifecycle('NEW1', 'created', { additional_metadata: { event_ticker: 'E1' } });
    await until(() => data.length === 1, 'the first message');
    expect(missedLifecycle).toEqual([]);
    server.skipSeq('market_lifecycle_v2');
    server.pushLifecycle('NEW2', 'created', { additional_metadata: { event_ticker: 'E1' } });
    await until(() => f.stats().gaps === 1, 'the gap');
    expect(missedLifecycle).toEqual([1]);
    expect(missedTrades()).toBe(0);
    expect(data).toHaveLength(2); // the message after the gap is still delivered
    server.pushLifecycleMessage('event_lifecycle', { event_ticker: 'E2' }); // dropped, but numbered with the rest (seen 2026-11-24)
    server.pushEventFeeUpdate('E1', null, null);
    await until(() => data.length === 3, 'a message after the gap');
    expect(missedLifecycle).toEqual([1]); // the sequence went on from the new number, the dropped message's included: no second gap
  });

  it('holds the lifecycle subscription for an event watch alone, shared by its watchers, until the grace after the last has gone', async () => {
    const { f } = make();
    f.setKey(signer());
    const a = f.watchEvent('E1');
    const b = f.watchEvent('E1');
    await until(() => 'market_lifecycle_v2' in server.subscriptions(), 'the lifecycle subscription');
    expect(server.subscriptions()).toEqual({ market_lifecycle_v2: ['*'] }); // and no market channel
    a();
    a(); // a second call does nothing
    await sleep(150);
    expect(server.subscriptions()).toEqual({ market_lifecycle_v2: ['*'] }); // the other watcher is still there
    b();
    await until(() => Object.keys(server.subscriptions()).length === 0, 'the unsubscribe after the grace');
  });

  it('keeps the lifecycle subscription while an event is watched after the last market watch has gone', async () => {
    const { f } = make();
    f.setKey(signer());
    const market = f.watch('M1', { book: false });
    f.watchEvent('E1');
    await until(() => server.tickersOf('ticker').join() === 'M1' && 'market_lifecycle_v2' in server.subscriptions(), 'the subscriptions');
    market();
    await until(() => server.tickersOf('ticker').length === 0, 'the market to go');
    await sleep(100);
    expect(server.subscriptions()).toEqual({ market_lifecycle_v2: ['*'] });
  });
});

describe('lifecycle messages for watched events: the review fixes', () => {
  it('subscribes the lifecycle channel again after a reconnect when only an event is watched', async () => {
    const { f, data } = make();
    f.setKey(signer());
    f.watchEvent('E1');
    await until(() => 'market_lifecycle_v2' in server.subscriptions(), 'the lifecycle subscription');
    server.disconnectAll();
    await until(() => f.stats().reconnects >= 1, 'a reconnect');
    await until(() => f.currentState === 'live' && 'market_lifecycle_v2' in server.subscriptions(), 'the lifecycle subscription again');
    expect(server.subscriptions()).toEqual({ market_lifecycle_v2: ['*'] });
    server.pushLifecycle('NEW1', 'created', { additional_metadata: { event_ticker: 'E1' } });
    await until(() => data.length === 1, 'the new market after the reconnect');
  });

  it('leaves no event-watch timer behind when it is stopped', () => {
    vi.useFakeTimers();
    try {
      const { f } = make();
      f.watchEvent('E1')(); // released at once: the grace timer is pending
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      f.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a created message without additional_metadata unless its market is itself watched', async () => {
    const { f, data } = make();
    f.setKey(signer());
    f.watchEvent('E1');
    await until(() => 'market_lifecycle_v2' in server.subscriptions(), 'the lifecycle subscription');
    server.pushLifecycle('NEW1', 'created', { open_ts: 5 }); // no event named: nothing says it belongs to a watched event
    server.pushLifecycle('NEW1', 'created', { additional_metadata: { event_ticker: 'E1' } }); // the marker, which does
    await until(() => data.length >= 1, 'the marker');
    expect(data).toMatchObject([{ kind: 'lifecycle', ticker: 'NEW1', eventTicker: 'E1' }]);
    f.watch('M1', { book: false });
    await until(() => server.tickersOf('ticker').join() === 'M1', 'the market watch');
    server.pushLifecycle('M1', 'created', { open_ts: 5 });
    await until(() => data.length === 2, 'the watched market\'s created');
    expect(data[1]).toMatchObject({ ticker: 'M1', eventTicker: null });
    expect(data).toHaveLength(2);
  });

  it('keeps a lifecycle message with an unreadable strike, and counts it', async () => {
    const { f, data } = make();
    f.setKey(signer());
    f.watch('M1', { book: false });
    await until(() => 'market_lifecycle_v2' in server.subscriptions(), 'the lifecycle subscription');
    server.pushLifecycle('M1', 'metadata_updated', { floor_strike: 'not a number', cap_strike: 3 });
    await until(() => data.length === 1, 'the message');
    expect(data[0]).toMatchObject({ kind: 'lifecycle', strikes: { floorStrike: null, capStrike: '3' }, unreadable: ['floor_strike'] });
    expect(f.stats()).toMatchObject({ unreadable: 1, bad: 0 });
  });
});
