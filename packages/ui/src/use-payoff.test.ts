import { describe, expect, it } from 'vitest';
import type { PayoffLeg, PayoffPresetSpec, PayoffView } from '@improvedbroccoli/protocol';
import type { Timers } from './data-port';
import type { PayoffHandle, PayoffLiveEvent, PayoffLiveListener, PayoffSpec } from './request-client';
import { EVENT_RETRY_MS, REFUSED_WITHOUT_WORDS } from './use-event-live';
import { watchPayoff, type PayoffState } from './use-payoff';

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

/** The data client's `livePayoff`, recorded: each subscription's spec, its listener, what went through its handle, and its closes. */
function fakeLive() {
  const subs: { spec: PayoffSpec; tell: (e: PayoffLiveEvent) => void; legs: PayoffLeg[][]; presets: PayoffPresetSpec[][]; closed: number }[] = [];
  const live = (spec: PayoffSpec, listener: PayoffLiveListener): PayoffHandle => {
    const sub = { spec, tell: listener, legs: [] as PayoffLeg[][], presets: [] as PayoffPresetSpec[][], closed: 0 };
    subs.push(sub);
    return {
      setLegs: (legs) => sub.legs.push(legs),
      setPresets: (presets) => sub.presets.push(presets),
      close: () => {
        sub.closed += 1;
      },
    };
  };
  return { subs, live };
}

const LEG_A: PayoffLeg = { ticker: 'KXEV-1-A', side: 'yes', quantity: 2, price: 40 };
const LEG_B: PayoffLeg = { ticker: 'KXEV-1-B', side: 'no', quantity: 1, price: null };
const PRESET: PayoffPresetSpec = { kind: 'inside', from: 1, to: 3, quantity: 5 };
const SPEC: PayoffSpec = { eventTicker: 'KXEV-1', legs: [LEG_A], presets: [PRESET] };
const VIEW = { eventTicker: 'KXEV-1', kind: 'bracket', legs: [LEG_A] } as unknown as PayoffView;
const OTHER_VIEW = { eventTicker: 'KXEV-2', kind: 'bracket', legs: [LEG_A] } as unknown as PayoffView;

function setup() {
  const timers = new FakeTimers();
  const { subs, live } = fakeLive();
  const states: PayoffState[] = [];
  const watch = watchPayoff(live, SPEC, (s) => states.push(s), timers);
  return { timers, subs, states, watch };
}

describe('watching a payoff preview', () => {
  it('subscribes once with the given spec, and tells each view', () => {
    const { subs, states } = setup();
    expect(subs.map((s) => s.spec)).toStrictEqual([SPEC]);
    subs[0]!.tell({ kind: 'view', view: VIEW });
    expect(states).toStrictEqual([{ view: VIEW, error: null }]);
  });

  it('sends legs and presets only when they change by JSON', () => {
    const { subs, watch } = setup();
    watch.setLegs([{ ...LEG_A }]);
    watch.setPresets([{ ...PRESET }]);
    expect(subs[0]!.legs).toStrictEqual([]);
    expect(subs[0]!.presets).toStrictEqual([]);
    watch.setLegs([LEG_A, LEG_B]);
    watch.setLegs([{ ...LEG_A }, { ...LEG_B }]);
    expect(subs[0]!.legs).toStrictEqual([[LEG_A, LEG_B]]);
    watch.setPresets([]);
    watch.setPresets([]);
    expect(subs[0]!.presets).toStrictEqual([[]]);
    // Back to the first legs is a change from the last ones sent.
    watch.setLegs([LEG_A]);
    expect(subs[0]!.legs).toStrictEqual([[LEG_A, LEG_B], [LEG_A]]);
    expect(subs).toHaveLength(1);
  });

  it('ignores a view for another event', () => {
    const { subs, states } = setup();
    subs[0]!.tell({ kind: 'view', view: OTHER_VIEW });
    expect(states).toStrictEqual([]);
  });

  it('a lost port clears the view and the error, and keeps the subscription (the request client sends it again)', () => {
    const { subs, states, timers } = setup();
    subs[0]!.tell({ kind: 'view', view: VIEW });
    subs[0]!.tell({ kind: 'reset' });
    expect(states.at(-1)).toStrictEqual({ view: null, error: null });
    subs[0]!.tell({ kind: 'unavailable', message: 'no' });
    subs[0]!.tell({ kind: 'reset' });
    expect(states.at(-1)).toStrictEqual({ view: null, error: null });
    expect(timers.pending.size).toBe(0); // the next port's subscribe replaces the retry
    expect(subs[0]!.closed).toBe(0);
    expect(subs).toHaveLength(1);
  });

  it(`a refusal shows the core's words and sends the latest legs again after ${EVENT_RETRY_MS} ms, until a view comes`, () => {
    const { subs, states, timers, watch } = setup();
    subs[0]!.tell({ kind: 'unavailable', message: 'live data is not available' });
    expect(states).toStrictEqual([{ view: null, error: 'live data is not available' }]);
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([EVENT_RETRY_MS]);
    expect(subs[0]!.closed).toBe(0);
    watch.setLegs([LEG_A, LEG_B]); // a change while refused goes through the handle (a fresh subscribe there)
    subs[0]!.tell({ kind: 'unavailable', message: 'live data is not available' }); // refused again: the same retry
    expect(timers.pending.size).toBe(1);
    timers.fireAll();
    expect(subs[0]!.legs).toStrictEqual([[LEG_A, LEG_B], [LEG_A, LEG_B]]); // the latest legs, the same ones included
    expect(states.at(-1)).toStrictEqual({ view: null, error: 'live data is not available' }); // the words stay
    subs[0]!.tell({ kind: 'unavailable', message: 'still not' });
    expect(timers.pending.size).toBe(1); // and again after each refusal
    subs[0]!.tell({ kind: 'view', view: VIEW });
    expect(states.at(-1)).toStrictEqual({ view: VIEW, error: null });
    expect(timers.pending.size).toBe(0); // not again once a view came
    expect(subs).toHaveLength(1);
  });

  it('a refusal with empty words shows a fixed line, so the panel still shows an error, and retries', () => {
    const { subs, states, timers } = setup();
    subs[0]!.tell({ kind: 'unavailable', message: '' });
    expect(states).toStrictEqual([{ view: null, error: REFUSED_WITHOUT_WORDS }]);
    expect(REFUSED_WITHOUT_WORDS).toBe('The core refused without saying why');
    expect(timers.pending.size).toBe(1);
  });

  it('retry sends the latest legs through the handle, even unchanged', () => {
    const { subs, watch } = setup();
    watch.retry();
    expect(subs[0]!.legs).toStrictEqual([[LEG_A]]);
    watch.setLegs([LEG_A]);
    expect(subs[0]!.legs).toHaveLength(1);
  });

  it('stopping ends the handle and the retry, hears and sends nothing more, and is safe twice', () => {
    const { subs, states, timers, watch } = setup();
    subs[0]!.tell({ kind: 'unavailable', message: 'no' });
    watch.stop();
    watch.stop();
    expect(subs[0]!.closed).toBe(1);
    expect(timers.pending.size).toBe(0);
    subs[0]!.tell({ kind: 'view', view: VIEW });
    expect(states).toHaveLength(1);
    watch.setLegs([LEG_B]);
    watch.setPresets([]);
    watch.retry();
    expect(subs[0]!.legs).toStrictEqual([]);
    expect(subs[0]!.presets).toStrictEqual([]);
  });
});
