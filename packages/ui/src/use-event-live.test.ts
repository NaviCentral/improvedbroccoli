import { describe, expect, it } from 'vitest';
import type { EventLiveView } from '@improvedbroccoli/protocol';
import type { Timers } from './data-port';
import type { EventLiveEvent, EventLiveListener, EventSpec } from './request-client';
import { EVENT_RETRY_MS, holdWatch, REFUSED_WITHOUT_WORDS, watchEventLive, type EventLiveState, type HeldWatch } from './use-event-live';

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

/** The data client's `liveEvent`, recorded: each subscription's spec, its listener, and whether it was stopped. */
function fakeLive() {
  const subs: { spec: EventSpec; tell: (e: EventLiveEvent) => void; stopped: number }[] = [];
  const live = (spec: EventSpec, listener: EventLiveListener): (() => void) => {
    const sub = { spec, tell: listener, stopped: 0 };
    subs.push(sub);
    return () => {
      sub.stopped += 1;
    };
  };
  return { subs, live };
}

const VIEW = { eventTicker: 'KXEV-1', state: 'ready' } as unknown as EventLiveView;
const SPEC = { eventTicker: 'KXEV-1', record: false };

function setup() {
  const timers = new FakeTimers();
  const { subs, live } = fakeLive();
  const states: EventLiveState[] = [];
  const stop = watchEventLive(live, SPEC, (s) => states.push(s), timers);
  return { timers, subs, states, stop };
}

describe('watching an event live', () => {
  it('subscribes once with the spec, and tells each view', () => {
    const { subs, states } = setup();
    expect(subs.map((s) => s.spec)).toStrictEqual([SPEC]);
    subs[0]!.tell({ kind: 'view', view: VIEW });
    expect(states).toStrictEqual([{ view: VIEW, error: '' }]);
  });

  it('a lost port clears the view and keeps the subscription (the request client sends it again)', () => {
    const { subs, states, timers } = setup();
    subs[0]!.tell({ kind: 'view', view: VIEW });
    subs[0]!.tell({ kind: 'reset' });
    expect(states.at(-1)).toStrictEqual({ view: undefined, error: '' });
    expect(subs[0]!.stopped).toBe(0);
    expect(timers.pending.size).toBe(0);
  });

  it(`a refusal shows the core's words, ends that subscription, and asks again on a fresh one after ${EVENT_RETRY_MS} ms`, () => {
    const { subs, states, timers } = setup();
    subs[0]!.tell({ kind: 'unavailable', message: 'live data is not available' });
    expect(states).toStrictEqual([{ view: undefined, error: 'live data is not available' }]);
    expect(subs[0]!.stopped).toBe(1);
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([EVENT_RETRY_MS]);
    expect(subs).toHaveLength(1);
    timers.fireAll();
    expect(subs).toHaveLength(2);
    expect(subs[1]!.spec).toStrictEqual(SPEC);
    subs[1]!.tell({ kind: 'view', view: VIEW });
    expect(states.at(-1)).toStrictEqual({ view: VIEW, error: '' });
  });

  it('a refusal with empty words shows a fixed line, so the panel still shows an error, and asks again', () => {
    const { subs, states, timers } = setup();
    subs[0]!.tell({ kind: 'unavailable', message: '' });
    expect(states).toStrictEqual([{ view: undefined, error: REFUSED_WITHOUT_WORDS }]);
    expect(REFUSED_WITHOUT_WORDS).toBe('The core refused without saying why');
    expect(timers.pending.size).toBe(1);
  });

  it('keeps asking again after each refusal, one retry at a time', () => {
    const { subs, timers } = setup();
    subs[0]!.tell({ kind: 'unavailable', message: 'no' });
    subs[0]!.tell({ kind: 'unavailable', message: 'no' }); // a second refusal under the same id waits for the same retry
    expect(timers.pending.size).toBe(1);
    timers.fireAll();
    subs[1]!.tell({ kind: 'unavailable', message: 'no' });
    expect(timers.pending.size).toBe(1);
    timers.fireAll();
    expect(subs).toHaveLength(3);
  });

  it('stopping ends the subscription and the retry, hears nothing more, and is safe twice', () => {
    const { subs, states, timers, stop } = setup();
    subs[0]!.tell({ kind: 'unavailable', message: 'no' });
    stop();
    stop();
    expect(timers.pending.size).toBe(0);
    subs[0]!.tell({ kind: 'view', view: VIEW });
    expect(states).toHaveLength(1);
    const second = setup();
    second.stop();
    expect(second.subs[0]!.stopped).toBe(1);
    second.subs[0]!.tell({ kind: 'view', view: VIEW });
    expect(second.states).toStrictEqual([]);
  });
});

describe('holdWatch', () => {
  const starter = (log: string[]) => () => {
    log.push('start');
    return { watch: null, stop: () => void log.push('stop') };
  };

  it("StrictMode's run, undo, run starts one watch and stops none", async () => {
    const slot: { current: HeldWatch<null> | null } = { current: null };
    const log: string[] = [];
    holdWatch(slot, 'a', starter(log)).release();
    const second = holdWatch(slot, 'a', starter(log));
    await Promise.resolve();
    expect(log).toEqual(['start']);
    second.release();
    await Promise.resolve();
    expect(log).toEqual(['start', 'stop']);
  });

  it('another key stops the old watch and starts a new one', async () => {
    const slot: { current: HeldWatch<null> | null } = { current: null };
    const log: string[] = [];
    holdWatch(slot, 'a', starter(log)).release();
    holdWatch(slot, 'b', starter(log));
    await Promise.resolve();
    expect(log).toEqual(['start', 'start', 'stop']);
    expect(slot.current?.key).toBe('b');
  });
});
