import type { EventLiveView } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { EVENT, tickerOf } from './fixtures';
import { harness, last, NOW, tick, TICKERS, useFakeClock } from './event-live-test-support';

// SYNTHETIC data only. Shared fakes: event-live-test-support.ts. This file: the value layer's wiring: the owner's probabilities, the account's reads and the value settings.
useFakeClock();

describe("the owner's probabilities and method", () => {
  const OTHER = `${EVENT}-OTHER`;
  /** A second event's subscription (id 8); the fake client answers any ticker, so it is open and pushing like the first. */
  const subscribeOther = (h: ReturnType<typeof harness>) => {
    const got: EventLiveView[] = [];
    const off = h.service.subscribe(8, { eventTicker: OTHER, record: false }, (m) => {
      if (m.type === 'event-live') got.push(m.view);
    });
    return { got, off };
  };

  it("builds every view with the event's method and values, the file's state and its notice", async () => {
    const h = harness();
    h.ownerStore.s.byEvent.set(EVENT, { method: 'shin', values: new Map([[TICKERS[1]!, 350]]) });
    h.ownerStore.s.notice = 'restored-from-backup';
    h.subscribe();
    await tick();
    expect(h.last().owner).toEqual({ state: 'ready', method: 'shin', notice: 'restored-from-backup' });
    expect(h.last().markets.map((m) => m.mine)).toEqual(TICKERS.map((t) => (t === TICKERS[1] ? 350 : null)));
    // even the view pushed before the first read has the owner's side
    expect(h.pushes[0]?.owner).toMatchObject({ method: 'shin' });
  });

  it("pushes only the changed event's view again, with its new method and values", async () => {
    const h = harness();
    // The other event has an owner side of its own, so a rebuild of it with the changed event's data would show in its view.
    h.ownerStore.s.byEvent.set(OTHER, { method: 'shin', values: new Map([[TICKERS[2]!, 250]]) });
    h.subscribe();
    const other = subscribeOther(h);
    await tick();
    const mine = h.pushes.length;
    const theirs = other.got.length;
    // A build of an event asks the store for its side, so a count of the asks says which events were built.
    const asked = vi.spyOn(h.ownerStore.owner, 'get');
    h.ownerStore.s.byEvent.set(EVENT, { method: 'multiplicative', values: new Map([[TICKERS[0]!, 100]]) });
    h.ownerStore.change(EVENT);
    await tick();
    expect(h.pushes.length).toBe(mine + 1);
    expect(h.last().owner.method).toBe('multiplicative');
    expect(h.row(TICKERS[0]!)?.mine).toBe(100);
    expect(other.got.length).toBe(theirs);
    expect(asked.mock.calls.map(([e]) => e)).not.toContain(OTHER);
    expect(other.got.at(-1)?.owner.method).toBe('shin');
    expect(other.got.at(-1)?.markets.find((m) => m.ticker === TICKERS[2])?.mine).toBe(250);
    other.off();
  });

  it('pushes every open event on a change for everything (null)', async () => {
    const h = harness();
    h.subscribe();
    const other = subscribeOther(h);
    await tick();
    const mine = h.pushes.length;
    const theirs = other.got.length;
    h.ownerStore.s.state = 'failed';
    h.ownerStore.change(null);
    await tick();
    expect(h.pushes.length).toBe(mine + 1);
    expect(other.got.length).toBe(theirs + 1);
    expect(h.last().owner.state).toBe('failed');
    other.off();
  });

  it("recomputes the fair probabilities when the method changes, and leaves the arbitrage flag as it was", async () => {
    const h = harness();
    h.subscribe();
    await tick();
    h.books();
    await tick();
    const before = h.last();
    h.ownerStore.s.byEvent.set(EVENT, { method: 'multiplicative', values: new Map() });
    h.ownerStore.change(EVENT);
    await tick();
    const after = h.last();
    expect(before.probability).toEqual({ kind: 'fair', method: 'power' });
    expect(after.probability).toEqual({ kind: 'fair', method: 'multiplicative' });
    expect(after.markets.map((m) => m.probability)).not.toEqual(before.markets.map((m) => m.probability));
    expect(after.arbitrage).toEqual(before.arbitrage);
  });

  it('ignores a change for an event nobody has open, and stops listening when the service stops', async () => {
    const h = harness();
    h.ownerStore.s.byEvent.set(EVENT, { method: 'shin', values: new Map([[TICKERS[0]!, 100]]) });
    h.subscribe();
    await tick();
    const n = h.pushes.length;
    // A build of an open event asks the store for its side, so no ask means nothing was rebuilt.
    const asked = vi.spyOn(h.ownerStore.owner, 'get');
    h.ownerStore.change(`${EVENT}-NOBODY`);
    await tick();
    expect(h.pushes.length).toBe(n);
    expect(asked).not.toHaveBeenCalled();
    expect(h.ownerStore.listeners.size).toBe(1);
    h.service.stop();
    expect(h.ownerStore.listeners.size).toBe(0);
    h.ownerStore.change(null);
    await tick();
    expect(h.pushes.length).toBe(n);
  });
});

describe("the account's reads and the value settings", () => {
  const OTHER = `${EVENT}-OTHER`;
  const subscribeOther = (h: ReturnType<typeof harness>) => {
    const got: EventLiveView[] = [];
    const off = h.service.subscribe(8, { eventTicker: OTHER, record: false }, (m) => {
      if (m.type === 'event-live') got.push(m.view);
    });
    return { got, off };
  };

  it('watches an event while any view of it is open: one watch for two views, stopped when the last leaves', async () => {
    const h = harness();
    const a = h.subscribe(false, 7);
    expect(h.accountStore.s.open.get(EVENT)).toBe(1);
    const b = h.subscribe(false, 9);
    await tick();
    expect(h.accountStore.s.watches).toBe(1);
    a();
    expect(h.accountStore.s.open.get(EVENT)).toBe(1);
    b();
    expect(h.accountStore.s.open.size).toBe(0);
    // opened again after it was released: a new watch
    h.subscribe(false, 10);
    expect(h.accountStore.s.open.get(EVENT)).toBe(1);
    expect(h.accountStore.s.watches).toBe(2);
  });

  it('watches each open event on its own, and an event Kalshi says is not there too (the owner may refresh it)', async () => {
    const h = harness();
    h.subscribe();
    const other = subscribeOther(h);
    expect([...h.accountStore.s.open.keys()].sort()).toEqual([EVENT, OTHER].sort());
    other.off();
    expect([...h.accountStore.s.open.keys()]).toEqual([EVENT]);

    const missing = harness();
    missing.c.state.fail.add('eventWithMarkets');
    missing.c.state.failStatus = 404;
    missing.subscribe();
    await tick();
    expect(missing.last().state).toBe('not-found');
    expect(missing.accountStore.s.open.get(EVENT)).toBe(1);
  });

  it('stops every watch when the service stops', async () => {
    const h = harness();
    h.subscribe();
    subscribeOther(h);
    await tick();
    expect(h.accountStore.s.open.size).toBe(2);
    h.service.stop();
    expect(h.accountStore.s.open.size).toBe(0);
  });

  it("builds every view with the settings and the account's reads for its own event", async () => {
    const h = harness();
    h.settingsStore.s.current = { bankroll: 500_000_000, kellyFraction: 0.5, spreadThreshold: 500, referenceSize: 200, interestRate: 0.035 };
    h.accountStore.s.positions.set(EVENT, { state: 'read', value: true, readAt: NOW / 1000 });
    h.accountStore.s.positions.set(OTHER, { state: 'read', value: false, readAt: NOW / 1000 + 5 });
    h.subscribe();
    const other = subscribeOther(h);
    await tick();
    // Each event is asked for its own positions, and only for those that are open.
    expect([...new Set(h.accountStore.s.positionsAsked)].sort()).toEqual([EVENT, OTHER].sort());
    expect(h.last().account).toEqual({
      settings: 'read',
      portfolio: { state: 'read', value: 1_200_000_000, readAt: NOW / 1000 },
      positions: { state: 'read', holdsAny: true, readAt: NOW / 1000 },
      bankroll: { source: 'typed', value: 500_000_000 },
    });
    // The other event's view holds the other event's positions, and shares the portfolio value and the settings.
    expect(other.got.at(-1)?.account).toEqual({
      settings: 'read',
      portfolio: { state: 'read', value: 1_200_000_000, readAt: NOW / 1000 },
      positions: { state: 'read', holdsAny: false, readAt: NOW / 1000 + 5 },
      bankroll: { source: 'typed', value: 500_000_000 },
    });
    // even the view pushed before the first read has them
    expect(h.pushes[0]?.account.portfolio.state).toBe('read');
    other.off();
  });

  it('withholds the value figures until the settings have been read, and pushes every open view again when they have been', async () => {
    const h = harness();
    h.settingsStore.s.read = false;
    h.settingsStore.s.current = { bankroll: 500_000_000, kellyFraction: 0.5, spreadThreshold: 1000, referenceSize: 100, interestRate: 0.035 };
    h.subscribe();
    const other = subscribeOther(h);
    await tick();
    h.books();
    await tick();
    expect(h.last().account).toMatchObject({ settings: 'reading', bankroll: null });
    expect(h.last().arbitrage).toEqual({ kind: 'withheld', reason: 'settings-not-read' });
    const before = h.row(tickerOf('A'))!.value.fair.yes;
    expect(before.probability).not.toBeNull();
    expect([before.ev, before.kelly]).toEqual([{ kind: 'withheld', reason: 'settings-not-read' }, { kind: 'withheld', reason: 'settings-not-read' }]);
    expect(other.got.at(-1)?.account).toMatchObject({ settings: 'reading', bankroll: null });
    const mine = h.pushes.length;
    const theirs = other.got.length;
    // The file is read: the holder tells its listeners, and every view is built and pushed again with its figures.
    h.settingsStore.s.read = true;
    h.settingsStore.change();
    await tick();
    expect(h.pushes.length).toBe(mine + 1);
    expect(other.got.length).toBe(theirs + 1);
    expect(h.last().account).toMatchObject({ settings: 'read', bankroll: { source: 'typed', value: 500_000_000 } });
    expect(h.last().arbitrage.kind).toBe('value');
    expect(h.row(tickerOf('A'))!.value.fair.yes.ev.kind).toBe('value');
    expect(other.got.at(-1)?.account.settings).toBe('read');
    other.off();
  });

  it("pushes only the changed event's view when its positions change", async () => {
    const h = harness();
    h.subscribe();
    const other = subscribeOther(h);
    await tick();
    const mine = h.pushes.length;
    const theirs = other.got.length;
    h.accountStore.s.positions.set(EVENT, { state: 'read', value: false, readAt: NOW / 1000 });
    h.accountStore.change(EVENT);
    await tick();
    expect(h.pushes.length).toBe(mine + 1);
    expect(h.last().account.positions).toEqual({ state: 'read', holdsAny: false, readAt: NOW / 1000 });
    expect(other.got.length).toBe(theirs);
    other.off();
  });

  it('pushes every open event when the portfolio value changes (null)', async () => {
    const h = harness();
    h.subscribe();
    const other = subscribeOther(h);
    await tick();
    const mine = h.pushes.length;
    const theirs = other.got.length;
    h.accountStore.s.portfolio = { state: 'read', value: 2_000_000_000, readAt: NOW / 1000 + 1 };
    h.accountStore.change(null);
    await tick();
    expect(h.pushes.length).toBe(mine + 1);
    expect(other.got.length).toBe(theirs + 1);
    expect(h.last().account.portfolio.value).toBe(2_000_000_000);
    other.off();
  });

  it('pushes every open event when the settings change, and ignores a positions change for an event nobody has open', async () => {
    const h = harness();
    h.subscribe();
    const other = subscribeOther(h);
    await tick();
    const mine = h.pushes.length;
    const theirs = other.got.length;
    h.accountStore.change(`${EVENT}-NOBODY`);
    await tick();
    expect(h.pushes.length).toBe(mine);
    h.settingsStore.s.current = { bankroll: 700_000_000, kellyFraction: 0.25, spreadThreshold: 1000, referenceSize: 100, interestRate: 0.035 };
    h.settingsStore.change();
    await tick();
    expect(h.pushes.length).toBe(mine + 1);
    expect(other.got.length).toBe(theirs + 1);
    expect(h.last().account.bankroll).toEqual({ source: 'typed', value: 700_000_000 });
    other.off();
  });

  it('pushes nothing after the service stops, and lets go of both listeners', async () => {
    const h = harness();
    h.subscribe();
    await tick();
    const n = h.pushes.length;
    expect(h.accountStore.listeners.size).toBe(1);
    expect(h.settingsStore.listeners.size).toBe(1);
    h.service.stop();
    expect(h.accountStore.listeners.size).toBe(0);
    expect(h.settingsStore.listeners.size).toBe(0);
    h.accountStore.change(null);
    h.settingsStore.change();
    await tick();
    expect(h.pushes.length).toBe(n);
  });
});
