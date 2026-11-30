import type { PayoffLeg, PayoffPresetSpec } from '@improvedbroccoli/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPayoffView } from './payoff-view';
import { EVENT } from './fixtures';
import { advance, harness, last, tick, TICKERS, useFakeClock } from './event-live-test-support';

// The preview's own arithmetic is payoff-view.test.ts's: here `buildPayoffView` is a spy whose view echoes its inputs, so what the
// subscription passes it (the legs, the rate, `settingsRead`, the event's context) and when it pushes are what is tested.
vi.mock('./payoff-view', () => ({
  buildPayoffView: vi.fn((i: { eventTicker: string; eventState: string; context: { eventTicker: string } | null; legs: unknown[]; presets: unknown[]; interestRate: number; settingsRead: boolean }) => ({
    eventTicker: i.eventTicker,
    kind: null,
    legs: i.legs,
    presets: i.presets,
    figures: { kind: 'withheld', reason: i.context === null ? 'no-fresh-event-read' : 'no-legs' },
    holdsAny: null,
    echo: { interestRate: i.interestRate, settingsRead: i.settingsRead, hasContext: i.context !== null },
  })),
}));

// SYNTHETIC data only. Shared fakes: event-live-test-support.ts. This file: the payoff preview subscription.
useFakeClock();

describe('the payoff preview subscription', () => {
  const LEG_A: PayoffLeg = { ticker: TICKERS[0]!, side: 'yes', quantity: 100, price: null };
  const LEG_B: PayoffLeg = { ticker: TICKERS[1]!, side: 'no', quantity: 200, price: 4000 };

  /** A payoff subscription on `EVENT`, its pushes kept: each is the whole message. */
  function payoff(h: ReturnType<typeof harness>, legs: PayoffLeg[] = [LEG_A], id = 21, presets: PayoffPresetSpec[] = []) {
    const got: { id: number; view: Record<string, unknown> }[] = [];
    const off = h.service.payoffSubscribe(id, { eventTicker: EVENT, legs, presets }, (m) => {
      if (m.type !== 'payoff-live') throw new Error('an unexpected push');
      got.push({ id: m.id, view: m.view as unknown as Record<string, unknown> });
    });
    return { got, off };
  }

  beforeEach(() => {
    vi.mocked(buildPayoffView).mockClear();
  });

  it('pushes a view built from its legs, to its own id, at once and again when the read arrives', async () => {
    const h = harness();
    const p = payoff(h, [LEG_A, LEG_B]);
    expect(p.got).toHaveLength(1);
    expect(p.got[0]).toMatchObject({ id: 21, view: { eventTicker: EVENT, legs: [LEG_A, LEG_B], echo: { hasContext: false } } });
    await tick();
    expect(p.got.length).toBeGreaterThan(1);
    expect(p.got[p.got.length - 1]).toMatchObject({ id: 21, view: { eventTicker: EVENT, legs: [LEG_A, LEG_B], echo: { hasContext: true } } });
    const lastCall = vi.mocked(buildPayoffView).mock.calls.at(-1)![0];
    expect(lastCall.context?.eventTicker).toBe(EVENT);
    expect(lastCall.context?.order).toEqual(TICKERS);
    p.off();
  });

  it('opens the shared event without recording, and an event view that joins uses the same state', async () => {
    const h = harness();
    const p = payoff(h);
    await tick();
    expect(h.service.openEvents()).toEqual([EVENT]);
    expect(h.reads()).toBe(1);
    expect(h.hub.subs.size).toBe(TICKERS.length);
    for (const s of h.hub.subs.values()) expect(s.spec.record).toBe(false);
    h.subscribe(true);
    await tick();
    expect(h.reads()).toBe(1);
    expect(h.hub.subs.size).toBe(TICKERS.length);
    expect(h.last().state).toBe('ready');
    p.off();
  });

  it('attaches to an event already open for a view, with no read or hub subscription of its own', async () => {
    const h = harness();
    h.subscribe(true);
    await tick();
    const watched = h.hub.subs.size;
    const p = payoff(h);
    await tick();
    expect(h.reads()).toBe(1);
    expect(h.hub.subs.size).toBe(watched);
    for (const s of h.hub.subs.values()) expect(s.spec.record).toBe(true); // the view's flag stands
    expect(p.got[p.got.length - 1]?.view).toMatchObject({ echo: { hasContext: true } });
    expect(h.last().eventTicker).toBe(EVENT);
    p.off();
  });

  it('builds again from new legs at the next tick, and not before', async () => {
    const h = harness();
    const p = payoff(h, [LEG_A]);
    await tick();
    const n = p.got.length;
    h.service.payoffLegs(21, [LEG_B]);
    expect(p.got).toHaveLength(n);
    await tick();
    expect(p.got).toHaveLength(n + 1);
    expect(p.got[n]?.view.legs).toEqual([LEG_B]);
    p.off();
  });

  it('passes the shared event\'s state: `reading`, then `ready`, and `not-found` once the event read says 404', async () => {
    const h = harness();
    const p = payoff(h);
    expect(vi.mocked(buildPayoffView).mock.calls.at(-1)![0].eventState).toBe('reading');
    await tick();
    expect(vi.mocked(buildPayoffView).mock.calls.at(-1)![0].eventState).toBe('ready');
    p.off();

    const m = harness();
    m.c.state.fail.add('eventWithMarkets');
    m.c.state.failStatus = 404;
    vi.mocked(buildPayoffView).mockClear();
    const q = payoff(m);
    await tick();
    expect(vi.mocked(buildPayoffView).mock.calls.at(-1)![0].eventState).toBe('not-found');
    q.off();
  });

  describe('an event that is not found after a good read', () => {
    /** An open payoff preview whose event read well, then answers 404 at the read after the first watch. */
    async function vanished(legs: PayoffLeg[] = [LEG_A]) {
      const h = harness();
      const p = payoff(h, legs);
      await tick();
      expect(vi.mocked(buildPayoffView).mock.calls.at(-1)![0].eventState).toBe('ready');
      h.c.state.fail.add('eventWithMarkets');
      h.c.state.failStatus = 404;
      await advance(5_000);
      return { h, p };
    }
    const lastInput = () => vi.mocked(buildPayoffView).mock.calls.at(-1)![0];

    it('builds the view with no context, and without building the event inputs', async () => {
      const { h, p } = await vanished();
      expect(lastInput()).toMatchObject({ eventState: 'not-found', context: null });
      expect(p.got.at(-1)?.view.echo).toMatchObject({ hasContext: false });
      expect(p.got.at(-1)?.id).toBe(21);
      const parts =vi.spyOn(h.ownerStore.owner, 'get'); // only the event's inputs read the owner's side
      h.service.payoffLegs(21, [LEG_B]);
      await advance(3_000);
      expect(parts).not.toHaveBeenCalled();
      expect(p.got.at(-1)?.view.legs).toEqual([LEG_B]);
      expect(lastInput()).toMatchObject({ eventState: 'not-found', context: null });
      p.off();
    });

    it('still gives the not-found view when building the inputs would throw', async () => {
      const { h, p } = await vanished();
      h.ownerStore.owner.get = () => {
        throw new Error('the owner store broke');
      };
      h.service.payoffLegs(21, [LEG_B]);
      await advance(3_000);
      expect(h.service.viewFailures).toBe(0);
      expect(p.got.at(-1)?.view.legs).toEqual([LEG_B]);
      expect(lastInput()).toMatchObject({ eventState: 'not-found', context: null });
      p.off();
    });

    it('builds the event inputs, not the not-found view, while the event is still being read or when its read failed', async () => {
      const h = harness();
      const owner = vi.spyOn(h.ownerStore.owner, 'get'); // only the event's inputs read the owner's side
      const p = payoff(h);
      expect(lastInput()).toMatchObject({ eventState: 'reading' });
      expect(owner).toHaveBeenCalled();
      p.off();

      const f = harness();
      f.c.state.fail.add('eventWithMarkets');
      const q = payoff(f);
      await tick();
      expect(lastInput()).toMatchObject({ eventState: 'failed' });
      const failedOwner = vi.spyOn(f.ownerStore.owner, 'get');
      f.service.payoffLegs(21, [LEG_B]);
      await advance(3_000);
      expect(lastInput()).toMatchObject({ eventState: 'failed' });
      expect(failedOwner).toHaveBeenCalled();
      q.off();
    });

    it('shows figures again when the event comes back through a new subscription', async () => {
      const { h, p } = await vanished();
      h.c.state.fail.delete('eventWithMarkets');
      const q = payoff(h, [LEG_B], 22);
      await advance(5_000); // the join's read waits out the 5 s since the last one began
      expect(lastInput()).toMatchObject({ eventState: 'ready' });
      expect(lastInput().context?.eventTicker).toBe(EVENT);
      expect(p.got.at(-1)?.view.echo).toMatchObject({ hasContext: true });
      expect(q.got.at(-1)?.view.echo).toMatchObject({ hasContext: true });
      p.off();
      q.off();
    });
  });

  it('ignores a legs update for an id that is not open or has been released', async () => {
    const h = harness();
    const p = payoff(h);
    await tick();
    const n = p.got.length;
    h.service.payoffLegs(999, [LEG_B]);
    p.off();
    h.service.payoffLegs(21, [LEG_B]);
    await tick();
    expect(p.got).toHaveLength(n);
  });

  const CARD_A: PayoffPresetSpec = { kind: 'above', from: null, to: null, quantity: 100 };
  const CARD_B: PayoffPresetSpec = { kind: 'inside', from: 1, to: 2, quantity: 300 };

  it('passes the preset cards it opened with, and builds again from new ones at the next tick, and not before', async () => {
    const h = harness();
    const p = payoff(h, [LEG_A], 21, [CARD_A]);
    await tick();
    expect(vi.mocked(buildPayoffView).mock.calls.at(-1)![0].presets).toEqual([CARD_A]);
    const n = p.got.length;
    h.service.payoffPresets(21, [CARD_B, CARD_A]);
    expect(p.got).toHaveLength(n);
    await tick();
    expect(p.got).toHaveLength(n + 1);
    expect(p.got[n]?.view.presets).toEqual([CARD_B, CARD_A]);
    expect(vi.mocked(buildPayoffView).mock.calls.at(-1)![0].presets).toEqual([CARD_B, CARD_A]);
    expect(vi.mocked(buildPayoffView).mock.calls.at(-1)![0].legs).toEqual([LEG_A]); // the legs stand
    h.service.payoffLegs(21, [LEG_B]);
    await tick();
    expect(vi.mocked(buildPayoffView).mock.calls.at(-1)![0].presets).toEqual([CARD_B, CARD_A]); // and the cards stand when the legs change
    p.off();
  });

  it('ignores a presets update for an id that is not open or has been released', async () => {
    const h = harness();
    const p = payoff(h);
    await tick();
    const n = p.got.length;
    h.service.payoffPresets(999, [CARD_A]);
    p.off();
    h.service.payoffPresets(21, [CARD_A]);
    await tick();
    expect(p.got).toHaveLength(n);
  });

  it('drops a released subscription from the service\'s map, so nothing is leaked; a stale release does not drop a newer one with the same id', async () => {
    const h = harness();
    expect(h.service.payoffCount()).toBe(0);
    const p = payoff(h);
    const other = payoff(h, [LEG_B], 22);
    expect(h.service.payoffCount()).toBe(2);
    p.off();
    expect(h.service.payoffCount()).toBe(1);
    p.off(); // idempotent
    expect(h.service.payoffCount()).toBe(1);
    const again = payoff(h, [LEG_A], 21); // the id is reused
    expect(h.service.payoffCount()).toBe(2);
    p.off(); // the old release again: the new subscription under the id stays
    expect(h.service.payoffCount()).toBe(2);
    again.off();
    other.off();
    expect(h.service.payoffCount()).toBe(0);
    const stopped = payoff(h, [LEG_A], 23);
    expect(h.service.payoffCount()).toBe(1);
    h.service.stop();
    expect(h.service.payoffCount()).toBe(0);
    stopped.off();
  });

  it('a release of a subscription that a newer one replaced under its id leaves the newer one fed', async () => {
    const h = harness();
    const old = payoff(h, [LEG_A]);
    const newer = payoff(h, [LEG_A], 21); // the same id, the old one not yet released
    await tick();
    old.off(); // the stale release: the id now belongs to the newer subscription
    expect(h.service.payoffCount()).toBe(1);
    const n = newer.got.length;
    h.service.payoffLegs(21, [LEG_B]);
    await tick();
    expect(newer.got).toHaveLength(n + 1);
    expect(newer.got.at(-1)?.view.legs).toEqual([LEG_B]);
    newer.off();
    expect(h.service.payoffCount()).toBe(0);
  });

  it('pushes a view that did not change only once, whatever ticks pass', async () => {
    const h = harness();
    const p = payoff(h);
    await tick();
    await advance(3000);
    const n = p.got.length;
    const builds = vi.mocked(buildPayoffView).mock.calls.length;
    await advance(3000);
    expect(vi.mocked(buildPayoffView).mock.calls.length).toBeGreaterThan(builds); // it was built again (the one-second recompute)
    expect(p.got).toHaveLength(n);
    h.service.payoffLegs(21, [{ ...LEG_A }]); // the same legs again are no change either
    await tick();
    expect(p.got).toHaveLength(n);
    p.off();
  });

  it('takes the interest rate and whether the settings were read from the settings source, at each build', async () => {
    const h = harness();
    h.settingsStore.s.read = false;
    h.settingsStore.s.current = { ...h.settingsStore.s.current, interestRate: 0.05 };
    const p = payoff(h);
    await tick();
    expect(p.got[p.got.length - 1]?.view.echo).toEqual({ interestRate: 0.05, settingsRead: false, hasContext: true });
    h.settingsStore.s.read = true;
    h.settingsStore.s.current = { ...h.settingsStore.s.current, interestRate: 0.02 };
    h.settingsStore.change();
    await tick();
    expect(p.got[p.got.length - 1]?.view.echo).toEqual({ interestRate: 0.02, settingsRead: true, hasContext: true });
    p.off();
  });

  it('frees the shared event when the last holder releases, whichever kind it is, and the release is idempotent', async () => {
    const h = harness();
    const p = payoff(h);
    const offView = h.subscribe();
    await tick();
    expect(h.accountStore.s.open.get(EVENT)).toBe(1);
    p.off();
    p.off();
    expect(h.service.openEvents()).toEqual([EVENT]); // the view still holds it
    expect(h.hub.subs.size).toBe(TICKERS.length);
    const n = p.got.length;
    await tick();
    expect(p.got).toHaveLength(n);
    offView();
    expect(h.service.openEvents()).toEqual([]);
    expect(h.hub.subs.size).toBe(0);
    expect(h.accountStore.s.open.size).toBe(0);

    const q = payoff(h, [LEG_A], 22);
    await tick();
    expect(h.service.openEvents()).toEqual([EVENT]);
    q.off();
    q.off();
    expect(h.service.openEvents()).toEqual([]);
    expect(h.hub.subs.size).toBe(0);
  });

  it('is ended by stop, which pushes nothing more, and a subscription after stop does nothing', async () => {
    const h = harness();
    const p = payoff(h);
    await tick();
    const n = p.got.length;
    h.service.stop();
    expect(h.service.openEvents()).toEqual([]);
    expect(h.hub.subs.size).toBe(0);
    await advance(3000);
    expect(p.got).toHaveLength(n);
    const late = payoff(h, [LEG_A], 23);
    expect(late.got).toHaveLength(0);
    late.off();
    p.off();
  });
});
