import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PauseApi, PauseStatus } from '@improvedbroccoli/protocol';
import { followPause, PAUSE_RETRY_CAP_MS, PAUSE_RETRY_FIRST_MS, pauseMarker, usablePause } from './pause-model';

const bad = (s: unknown): PauseStatus => s as PauseStatus;

describe('pauseMarker', () => {
  it('shows TRADING PAUSED, amber, for a trading pause', () => {
    expect(pauseMarker('trading')).toEqual({ text: 'TRADING PAUSED', tone: 'trading' });
  });

  it('shows EXCHANGE PAUSED, red, for an exchange pause', () => {
    expect(pauseMarker('exchange')).toEqual({ text: 'EXCHANGE PAUSED', tone: 'exchange' });
  });

  it('shows nothing for none, unknown and null', () => {
    expect(pauseMarker('none')).toBeNull();
    expect(pauseMarker('unknown')).toBeNull();
    expect(pauseMarker(null)).toBeNull();
  });

  it('shows nothing for anything else', () => {
    for (const s of [undefined, '', 'paused', 'TRADING', 0, 1, true, {}, { status: 'trading' }]) {
      expect(pauseMarker(bad(s))).toBeNull();
    }
  });
});

describe('usablePause', () => {
  it('accepts an object with state and onState functions', () => {
    const api = { state: async () => null, onState: () => () => undefined };
    expect(usablePause(api)).toBe(api);
  });

  it('rejects anything else', () => {
    expect(usablePause(undefined)).toBeUndefined();
    expect(usablePause(null)).toBeUndefined();
    expect(usablePause('pause')).toBeUndefined();
    expect(usablePause({})).toBeUndefined();
    expect(usablePause({ state: async () => null })).toBeUndefined();
    expect(usablePause({ onState: () => () => undefined })).toBeUndefined();
    expect(usablePause({ state: 1, onState: 2 })).toBeUndefined();
  });
});

interface Fake {
  api: PauseApi;
  emit(s: PauseStatus): void;
  focus(): void;
  focusSubscribe: (cb: () => void) => () => void;
  focusListeners(): number;
  listeners(): number;
  stateCalls: number;
}

function fake(opts: { onState?: 'throw'; impl?: () => Promise<PauseStatus | null> } = {}): Fake {
  const listeners = new Set<(s: PauseStatus) => void>();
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
        return opts.impl ? opts.impl() : Promise.resolve('trading');
      },
      onState: (l) => {
        if (opts.onState === 'throw') throw new Error('no subscribe');
        listeners.add(l);
        return () => listeners.delete(l);
      },
    },
  };
  return f;
}

describe('followPause', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('subscribes, reads the status and applies it', async () => {
    const f = fake();
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.listeners()).toBe(1);
    expect(seen).toEqual(['trading']);
  });

  it('applies every change', async () => {
    const f = fake();
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    f.emit('exchange');
    expect(seen.at(-1)).toBe('exchange');
    f.emit('none');
    expect(seen.at(-1)).toBe('none');
  });

  it('drops a read answered after a change arrived', async () => {
    let resolve: (s: PauseStatus | null) => void = () => undefined;
    const f = fake({ impl: () => new Promise((r) => (resolve = r)) });
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s));
    f.emit('none');
    resolve('trading');
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['none']);
  });

  it('retries a null read after 1 s, doubling up to the cap, until a status is known', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS * 2);
    expect(f.stateCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_CAP_MS * 10);
    // The delay is capped, so reads keep coming at least every 30 s.
    expect(f.stateCalls).toBeGreaterThanOrEqual(3 + 9);
    expect(seen).toEqual([]);
  });

  it('retries a read that answers unknown, shows it, and stops once a status is known', async () => {
    let n = 0;
    const f = fake({ impl: () => Promise.resolve(++n < 3 ? 'unknown' : 'exchange') });
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['unknown']);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS * 2);
    expect(seen).toEqual(['unknown', 'unknown', 'exchange']);
    const calls = f.stateCalls;
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_CAP_MS);
    expect(f.stateCalls).toBe(calls);
  });

  it('retries a rejected or throwing read, then shows the status once it answers', async () => {
    let n = 0;
    const f = fake({
      impl: () => {
        n += 1;
        if (n === 1) return Promise.reject(new Error('no'));
        if (n === 2) throw new Error('threw');
        return Promise.resolve('trading');
      },
    });
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS * 2);
    expect(seen).toEqual(['trading']);
    const calls = f.stateCalls;
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_CAP_MS);
    expect(f.stateCalls).toBe(calls);
  });

  it('does not accept a malformed read, and keeps retrying', async () => {
    const f = fake({ impl: () => Promise.resolve(bad('paused')) });
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    expect(seen).toEqual([]);
    expect(f.stateCalls).toBe(2);
  });

  it('reads again on focus', async () => {
    const f = fake();
    followPause(f.api, () => undefined, f.focusSubscribe);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(2);
  });

  it('with a subscribe that throws, accepts no status, retries, and does not throw out', async () => {
    const f = fake({ onState: 'throw' });
    const seen: PauseStatus[] = [];
    expect(() => followPause(f.api, (s) => seen.push(s))).not.toThrow();
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS * 4);
    expect(seen).toEqual([]);
    expect(f.stateCalls).toBe(0);
  });

  it('survives a throwing apply', async () => {
    const f = fake();
    followPause(f.api, () => {
      throw new Error('handler');
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
  });

  it('stops listening, stops the timer and drops a late answer', async () => {
    let resolve: (s: PauseStatus | null) => void = () => undefined;
    const f = fake({ impl: () => new Promise((r) => (resolve = r)) });
    const seen: PauseStatus[] = [];
    const follower = followPause(f.api, (s) => seen.push(s), f.focusSubscribe);
    follower.stop();
    expect(f.listeners()).toBe(0);
    expect(f.focusListeners()).toBe(0);
    resolve('trading');
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_CAP_MS * 2);
    expect(seen).toEqual([]);
    expect(f.stateCalls).toBe(1);
  });

  it('leaves no timer behind after stop', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    const follower = followPause(f.api, () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    follower.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('subscribes once, however many reads are made', async () => {
    const f = fake();
    followPause(f.api, () => undefined, f.focusSubscribe);
    await vi.advanceTimersByTimeAsync(0);
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(3);
    expect(f.listeners()).toBe(1);
  });

  it('keeps one retry timer while an unknown status waits, even when a focus reads again', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    followPause(f.api, () => undefined, f.focusSubscribe);
    await vi.advanceTimersByTimeAsync(0);
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(3);
    // The next retry is 2 s after that read, so nothing fires 1 s later.
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(3);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('retries after a change that is unknown, even though the read was known', async () => {
    const f = fake();
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_CAP_MS);
    expect(f.stateCalls).toBe(1);
    f.emit('unknown');
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(2);
    expect(seen.at(-1)).toBe('trading');
  });

  it('does not throw out of a change when the page handler throws, and still retries an unknown one', async () => {
    const f = fake();
    followPause(f.api, () => {
      throw new Error('handler');
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(() => f.emit('none')).not.toThrow();
    expect(() => f.emit('unknown')).not.toThrow();
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(2);
  });

  it('a known status cancels the waiting retry', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    followPause(f.api, () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    f.emit('none');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_CAP_MS * 2);
    expect(f.stateCalls).toBe(1);
  });

  it('a known status resets the retry wait to 1 s', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    followPause(f.api, () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS * 2);
    expect(f.stateCalls).toBe(3);
    // The next wait would be 4 s. A known status, then an unknown one, starts again from 1 s.
    f.emit('none');
    f.emit('unknown');
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(4);
  });

  it('applies a broadcast of unknown after a known status, so the band can go', async () => {
    const f = fake();
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['trading']);
    f.emit('unknown');
    expect(seen).toEqual(['trading', 'unknown']);
  });

  it('keeps a known status when a later read answers null or rejects', async () => {
    let next: () => Promise<PauseStatus | null> = () => Promise.resolve('trading');
    const f = fake({ impl: () => next() });
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s), f.focusSubscribe);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['trading']);
    next = () => Promise.resolve(null);
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    next = () => Promise.reject(new Error('no'));
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    next = () => {
      throw new Error('threw');
    };
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(4);
    expect(seen).toEqual(['trading']);
  });

  it('a read that answers unknown clears a shown pause, and keeps retrying', async () => {
    let next: () => Promise<PauseStatus | null> = () => Promise.resolve('exchange');
    const f = fake({ impl: () => next() });
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s), f.focusSubscribe);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['exchange']);
    next = () => Promise.resolve('unknown');
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['exchange', 'unknown']);
    const calls = f.stateCalls;
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(calls + 1);
  });

  it('retries a read that never settles, and ignores its stale answer when it does settle', async () => {
    const stale: Array<(s: PauseStatus | null) => void> = [];
    let n = 0;
    const f = fake({ impl: () => (++n === 1 ? new Promise((r) => stale.push(r)) : Promise.resolve('none')) });
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(PAUSE_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(2);
    expect(seen).toEqual(['none']);
    stale[0]!('trading');
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['none']);
  });

  it('shows only the newest read when two overlap, even if the older answers last', async () => {
    const resolvers: Array<(s: PauseStatus | null) => void> = [];
    const f = fake({ impl: () => new Promise((r) => resolvers.push(r)) });
    const seen: PauseStatus[] = [];
    followPause(f.api, (s) => seen.push(s), f.focusSubscribe);
    f.focus();
    expect(resolvers.length).toBe(2);
    resolvers[1]!('exchange');
    await vi.advanceTimersByTimeAsync(0);
    resolvers[0]!('none');
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['exchange']);
  });
});
