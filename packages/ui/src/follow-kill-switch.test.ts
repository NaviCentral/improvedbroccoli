import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KillSwitchApi, KillSwitchState } from '@improvedbroccoli/protocol';
import { followKillSwitch, RETRY_CAP_MS, RETRY_FIRST_MS } from './follow-kill-switch';

const st = (over: Partial<KillSwitchState> = {}): KillSwitchState => ({ latched: false, saving: false, triggerPending: false, rearming: false, ...over });

interface Fake {
  api: KillSwitchApi;
  emit(s: KillSwitchState): void;
  focus(): void;
  focusSubscribe: (cb: () => void) => () => void;
  focusListeners(): number;
  listeners(): number;
  stateCalls: number;
}

/** A fake kill switch whose `state()` answers by `impl` (a new answer each call). */
function fake(opts: { onState?: 'throw'; impl?: () => Promise<KillSwitchState | null> } = {}): Fake {
  const listeners = new Set<(s: KillSwitchState) => void>();
  const focusers = new Set<() => void>();
  const f: Fake = {
    emit: (s) => listeners.forEach((l) => l(s)),
    focus: () => focusers.forEach((l) => l()),
    focusSubscribe: (cb) => {
      focusers.add(cb);
      return () => focusers.delete(cb);
    },
    focusListeners: () => focusers.size,
    listeners: () => listeners.size,
    stateCalls: 0,
    api: {
      state: () => {
        f.stateCalls += 1;
        return opts.impl ? opts.impl() : Promise.resolve(st({ latched: true }));
      },
      onState: (l) => {
        if (opts.onState === 'throw') throw new Error('no subscribe');
        listeners.add(l);
        return () => listeners.delete(l);
      },
      press: () => Promise.resolve(true),
      rearm: () => Promise.resolve(null),
    },
  };
  return f;
}

const flush = async () => {
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('followKillSwitch', () => {
  it('subscribes first, then reads, and applies the answer', async () => {
    const f = fake();
    const seen: boolean[] = [];
    followKillSwitch(f.api, (s) => seen.push(s.latched));
    expect(f.listeners()).toBe(1);
    await flush();
    expect(seen).toEqual([true]);
  });

  it('applies every change', async () => {
    const f = fake();
    const seen: boolean[] = [];
    followKillSwitch(f.api, (s) => seen.push(s.latched));
    await flush();
    f.emit(st({ latched: false }));
    f.emit(st({ latched: true }));
    expect(seen).toEqual([true, false, true]);
  });

  it('a change that arrives before the read answers wins', async () => {
    let answer: (s: KillSwitchState | null) => void = () => undefined;
    const f = fake({ impl: () => new Promise((r) => (answer = r)) });
    const seen: string[] = [];
    followKillSwitch(f.api, (s) => seen.push(s.latched ? 'latched' : 'not latched'));
    await flush();
    f.emit(st({ latched: false }));
    answer(st({ latched: true }));
    await flush();
    expect(seen).toEqual(['not latched']);
  });

  it('a null read stays unknown and is retried at 1 s, doubling to a cap of 30 s', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    const seen: unknown[] = [];
    followKillSwitch(f.api, (s) => seen.push(s));
    await flush();
    expect(f.stateCalls).toBe(1);
    expect(seen).toEqual([]);
    const waits = [RETRY_FIRST_MS, 2000, 4000, 8000, 16000, RETRY_CAP_MS, RETRY_CAP_MS];
    let calls = 1;
    for (const w of waits) {
      await vi.advanceTimersByTimeAsync(w - 1);
      expect(f.stateCalls).toBe(calls);
      await vi.advanceTimersByTimeAsync(1);
      calls += 1;
      expect(f.stateCalls).toBe(calls);
    }
    expect(RETRY_FIRST_MS).toBe(1000);
    expect(RETRY_CAP_MS).toBe(30000);
    expect(seen).toEqual([]);
  });

  it('a rejected or throwing read stays unknown and is retried, and the first good answer is applied and ends the retries', async () => {
    let n = 0;
    const f = fake({
      impl: () => {
        n += 1;
        if (n === 1) return Promise.reject(new Error('no'));
        if (n === 2) throw new Error('no function');
        return Promise.resolve(st({ latched: true }));
      },
    });
    const seen: boolean[] = [];
    followKillSwitch(f.api, (s) => seen.push(s.latched));
    await flush();
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.stateCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.stateCalls).toBe(3);
    expect(seen).toEqual([true]);
    await vi.advanceTimersByTimeAsync(120000);
    expect(f.stateCalls).toBe(3);
  });

  it('a malformed answer is unknown too', async () => {
    const f = fake({ impl: () => Promise.resolve({ latched: 'no' } as unknown as KillSwitchState) });
    const seen: unknown[] = [];
    followKillSwitch(f.api, (s) => seen.push(s));
    await flush();
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.stateCalls).toBe(2);
  });

  it('a change that makes the state known ends the retries', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    const seen: boolean[] = [];
    followKillSwitch(f.api, (s) => seen.push(s.latched));
    await flush();
    f.emit(st({ latched: true }));
    await vi.advanceTimersByTimeAsync(120000);
    expect(f.stateCalls).toBe(1);
    expect(seen).toEqual([true]);
  });

  it('a read that answers null does not replace a known state, and does not retry', async () => {
    let answer: KillSwitchState | null = st({ latched: true });
    const f = fake({ impl: () => Promise.resolve(answer) });
    const seen: boolean[] = [];
    const follower = followKillSwitch(f.api, (s) => seen.push(s.latched));
    await flush();
    answer = null;
    await expect(follower.refresh()).resolves.toEqual(st({ latched: true }));
    await vi.advanceTimersByTimeAsync(120000);
    expect(f.stateCalls).toBe(2);
    expect(seen).toEqual([true]);
  });

  it('reads again on focus, even when the state is known', async () => {
    const f = fake();
    const seen: boolean[] = [];
    followKillSwitch(f.api, (s) => seen.push(s.latched), f.focusSubscribe);
    await flush();
    expect(f.stateCalls).toBe(1);
    f.focus();
    await flush();
    expect(f.stateCalls).toBe(2);
  });

  it('refresh reads again, applies the answer and resolves to the state', async () => {
    let answer = st({ latched: true });
    const f = fake({ impl: () => Promise.resolve(answer) });
    const seen: boolean[] = [];
    const follower = followKillSwitch(f.api, (s) => seen.push(s.latched));
    await flush();
    answer = st({ latched: false });
    await expect(follower.refresh()).resolves.toEqual(st({ latched: false }));
    expect(seen).toEqual([true, false]);
  });

  it('only the newest read is accepted when two are out', async () => {
    const answers: ((s: KillSwitchState | null) => void)[] = [];
    const f = fake({ impl: () => new Promise((r) => answers.push(r)) });
    const seen: boolean[] = [];
    const follower = followKillSwitch(f.api, (s) => seen.push(s.latched));
    await flush();
    const second = follower.refresh();
    answers[1]!(st({ latched: false }));
    await second;
    answers[0]!(st({ latched: true }));
    await flush();
    expect(seen).toEqual([false]);
  });

  it('a first read that never settles is retried after the first delay, and its late answer is dropped when a newer read answered', async () => {
    const answers: ((s: KillSwitchState | null) => void)[] = [];
    let n = 0;
    const f = fake({
      impl: () => {
        n += 1;
        if (n === 1) return new Promise((r) => answers.push(r));
        return Promise.resolve(st({ latched: false }));
      },
    });
    const seen: boolean[] = [];
    followKillSwitch(f.api, (s) => seen.push(s.latched));
    await flush();
    expect(f.stateCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(RETRY_FIRST_MS - 1);
    expect(f.stateCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.stateCalls).toBe(2);
    expect(seen).toEqual([false]);
    answers[0]!(st({ latched: true }));
    await flush();
    expect(seen).toEqual([false]);
    await vi.advanceTimersByTimeAsync(120000);
    expect(f.stateCalls).toBe(2);
  });

  it('a read that never settles is retried again, one timer at a time, doubling the delay, and stop ends it', async () => {
    const f = fake({ impl: () => new Promise(() => undefined) });
    const follower = followKillSwitch(f.api, () => undefined);
    await flush();
    expect(f.stateCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(2000 - 1);
    expect(f.stateCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.stateCalls).toBe(3);
    follower.stop();
    await vi.advanceTimersByTimeAsync(120000);
    expect(f.stateCalls).toBe(3);
  });

  it('stop drops a late answer, stops the timers and the listeners, and later reads do nothing', async () => {
    let answer: (s: KillSwitchState | null) => void = () => undefined;
    const f = fake({ impl: () => new Promise((r) => (answer = r)) });
    const seen: unknown[] = [];
    const follower = followKillSwitch(f.api, (s) => seen.push(s), f.focusSubscribe);
    await flush();
    follower.stop();
    answer(st({ latched: true }));
    await flush();
    expect(seen).toEqual([]);
    expect(f.listeners()).toBe(0);
    expect(f.focusListeners()).toBe(0);
    f.focus();
    await follower.refresh();
    expect(f.stateCalls).toBe(1);
  });

  it('stop ends the retry timer', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    const follower = followKillSwitch(f.api, () => undefined);
    await flush();
    follower.stop();
    await vi.advanceTimersByTimeAsync(120000);
    expect(f.stateCalls).toBe(1);
  });

  it('a page handler that throws on a change does not throw out to the message from main', async () => {
    const f = fake();
    let calls = 0;
    followKillSwitch(f.api, () => {
      calls += 1;
      throw new Error('page handler');
    });
    await flush();
    expect(() => f.emit(st({ latched: true }))).not.toThrow();
    expect(calls).toBeGreaterThanOrEqual(2); // the read's answer and the change both reached it
  });

  it('stays unknown when subscribing throws, does not ask, and never throws out', async () => {
    const f = fake({ onState: 'throw' });
    const seen: unknown[] = [];
    const follower = followKillSwitch(f.api, (s) => seen.push(s), f.focusSubscribe);
    await flush();
    expect(seen).toEqual([]);
    expect(f.stateCalls).toBe(0);
    await expect(follower.refresh()).resolves.toBeNull();
    expect(f.stateCalls).toBe(0);
    follower.stop();
  });

  it('a throwing subscribe is retried, and a later good one subscribes and reads', async () => {
    let throws = true;
    const listeners = new Set<(s: KillSwitchState) => void>();
    const api: KillSwitchApi = {
      state: () => Promise.resolve(st({ latched: true })),
      onState: (l) => {
        if (throws) throw new Error('no subscribe');
        listeners.add(l);
        return () => listeners.delete(l);
      },
      press: () => Promise.resolve(true),
      rearm: () => Promise.resolve(null),
    };
    const seen: boolean[] = [];
    followKillSwitch(api, (s) => seen.push(s.latched));
    await flush();
    expect(seen).toEqual([]);
    throws = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen).toEqual([true]);
    expect(listeners.size).toBe(1);
  });

  it('a throwing apply, a throwing focus subscription and a throwing stop never throw out', async () => {
    const api: KillSwitchApi = {
      state: () => Promise.resolve(st({ latched: true })),
      onState: () => () => {
        throw new Error('off failed');
      },
      press: () => Promise.resolve(true),
      rearm: () => Promise.resolve(null),
    };
    const follower = followKillSwitch(
      api,
      () => {
        throw new Error('apply failed');
      },
      () => {
        throw new Error('no focus');
      },
    );
    await flush();
    await expect(follower.refresh()).resolves.toEqual(st({ latched: true }));
    expect(() => follower.stop()).not.toThrow();
  });
});
