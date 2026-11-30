import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TradingLockApi, TradingLockState } from '@improvedbroccoli/protocol';
import { followTradingLock, LOCK_RETRY_CAP_MS, LOCK_RETRY_FIRST_MS, lockMarker, usableTradingLock } from './trading-lock-model';

const st = (over: Partial<TradingLockState> = {}): TradingLockState => ({ locked: false, saving: false, ...over });
const bad = (over: Record<string, unknown>): TradingLockState => ({ ...st(), ...over }) as unknown as TradingLockState;

describe('lockMarker', () => {
  it('shows LOCK STATUS UNKNOWN, amber, when the state is not known', () => {
    expect(lockMarker(null)).toEqual({ text: 'LOCK STATUS UNKNOWN', tone: 'unknown' });
    expect(lockMarker('locked' as unknown as TradingLockState)).toEqual({ text: 'LOCK STATUS UNKNOWN', tone: 'unknown' });
  });

  it('shows nothing while unlocked, saving or not', () => {
    expect(lockMarker(st())).toBeNull();
    expect(lockMarker(st({ saving: true }))).toBeNull();
  });

  it('shows LOCKED, red, while locked', () => {
    expect(lockMarker(st({ locked: true }))).toEqual({ text: 'LOCKED', tone: 'locked' });
  });

  it('adds SAVING while a locked state is not saved yet, for a saving of exactly true', () => {
    expect(lockMarker(st({ locked: true, saving: true }))).toEqual({ text: 'LOCKED · SAVING', tone: 'locked' });
    expect(lockMarker(bad({ locked: true, saving: 'yes' }))).toEqual({ text: 'LOCKED', tone: 'locked' });
  });

  it('shows LOCKED for a state that is not plainly unlocked', () => {
    for (const locked of [undefined, null, 'false', 0, 1, 'yes', {}]) {
      expect(lockMarker(bad({ locked }))).toEqual({ text: 'LOCKED', tone: 'locked' });
    }
  });
});

describe('usableTradingLock', () => {
  it('accepts an object with state and onState functions', () => {
    const api = { state: async () => null, onState: () => () => undefined };
    expect(usableTradingLock(api)).toBe(api);
  });

  it('rejects anything else', () => {
    expect(usableTradingLock(undefined)).toBeUndefined();
    expect(usableTradingLock(null)).toBeUndefined();
    expect(usableTradingLock('lock')).toBeUndefined();
    expect(usableTradingLock({})).toBeUndefined();
    expect(usableTradingLock({ state: async () => null })).toBeUndefined();
    expect(usableTradingLock({ onState: () => () => undefined })).toBeUndefined();
    expect(usableTradingLock({ state: 1, onState: 2 })).toBeUndefined();
  });
});

interface Fake {
  api: Pick<TradingLockApi, 'state' | 'onState'>;
  emit(s: TradingLockState): void;
  focus(): void;
  focusSubscribe: (cb: () => void) => () => void;
  focusListeners(): number;
  listeners(): number;
  stateCalls: number;
}

function fake(opts: { onState?: 'throw'; impl?: () => Promise<TradingLockState | null> } = {}): Fake {
  const listeners = new Set<(s: TradingLockState) => void>();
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
        return opts.impl ? opts.impl() : Promise.resolve(st({ locked: true }));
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

describe('followTradingLock', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('subscribes, reads the state and applies it', async () => {
    const f = fake();
    const seen: TradingLockState[] = [];
    followTradingLock(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.listeners()).toBe(1);
    expect(seen).toEqual([st({ locked: true })]);
  });

  it('applies every change', async () => {
    const f = fake();
    const seen: TradingLockState[] = [];
    followTradingLock(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    f.emit(st({ locked: false }));
    expect(seen.at(-1)).toEqual(st({ locked: false }));
  });

  it('drops a read answered after a change arrived', async () => {
    let resolve: (s: TradingLockState | null) => void = () => undefined;
    const f = fake({ impl: () => new Promise((r) => (resolve = r)) });
    const seen: TradingLockState[] = [];
    followTradingLock(f.api, (s) => seen.push(s));
    f.emit(st({ locked: false }));
    resolve(st({ locked: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([st({ locked: false })]);
  });

  it('retries an unknown read after 1 s, doubling up to the cap, until a state is known', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    const seen: TradingLockState[] = [];
    followTradingLock(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS * 2);
    expect(f.stateCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_CAP_MS * 10);
    // The delay is capped, so reads keep coming at least every 30 s.
    expect(f.stateCalls).toBeGreaterThanOrEqual(3 + 9);
    expect(seen).toEqual([]);
  });

  it('retries a rejected or throwing read, then shows the state once it answers', async () => {
    let n = 0;
    const f = fake({
      impl: () => {
        n += 1;
        if (n === 1) return Promise.reject(new Error('no'));
        if (n === 2) throw new Error('threw');
        return Promise.resolve(st({ locked: true }));
      },
    });
    const seen: TradingLockState[] = [];
    followTradingLock(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS * 2);
    expect(seen).toEqual([st({ locked: true })]);
    const calls = f.stateCalls;
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_CAP_MS);
    expect(f.stateCalls).toBe(calls);
  });

  it('does not accept a malformed read, and keeps retrying', async () => {
    const f = fake({ impl: () => Promise.resolve({ locked: 'no' } as unknown as TradingLockState) });
    const seen: TradingLockState[] = [];
    followTradingLock(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS);
    expect(seen).toEqual([]);
    expect(f.stateCalls).toBe(2);
  });

  it('reads again on focus', async () => {
    const f = fake();
    followTradingLock(f.api, () => undefined, f.focusSubscribe);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(2);
  });

  it('with a subscribe that throws, accepts no state, retries, and does not throw out', async () => {
    const f = fake({ onState: 'throw' });
    const seen: TradingLockState[] = [];
    expect(() => followTradingLock(f.api, (s) => seen.push(s))).not.toThrow();
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS * 4);
    expect(seen).toEqual([]);
    expect(f.stateCalls).toBe(0);
  });

  it('survives a throwing apply', async () => {
    const f = fake();
    followTradingLock(f.api, () => {
      throw new Error('handler');
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
  });

  it('stops listening, stops the timer and drops a late answer', async () => {
    let resolve: (s: TradingLockState | null) => void = () => undefined;
    const f = fake({ impl: () => new Promise((r) => (resolve = r)) });
    const seen: TradingLockState[] = [];
    const follower = followTradingLock(f.api, (s) => seen.push(s), f.focusSubscribe);
    follower.stop();
    expect(f.listeners()).toBe(0);
    expect(f.focusListeners()).toBe(0);
    resolve(st({ locked: true }));
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_CAP_MS * 2);
    expect(seen).toEqual([]);
    expect(f.stateCalls).toBe(1);
  });

  it('leaves no timer behind after stop', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    const follower = followTradingLock(f.api, () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    follower.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('subscribes once, however many reads are made', async () => {
    const f = fake();
    followTradingLock(f.api, () => undefined, f.focusSubscribe);
    await vi.advanceTimersByTimeAsync(0);
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(3);
    expect(f.listeners()).toBe(1);
  });

  it('keeps one retry timer while an unknown state waits, even when a focus reads again', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    followTradingLock(f.api, () => undefined, f.focusSubscribe);
    await vi.advanceTimersByTimeAsync(0);
    f.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(3);
    // The next retry is 2 s after that read, so nothing fires 1 s later.
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(3);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('retries after a change that is unknown, even though the read was known', async () => {
    const f = fake();
    const seen: TradingLockState[] = [];
    followTradingLock(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_CAP_MS);
    expect(f.stateCalls).toBe(1);
    f.emit(bad({ locked: 'x' }));
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(2);
    expect(seen.at(-1)).toEqual(st({ locked: true }));
  });

  it('does not throw out of a change when the page handler throws, and still retries an unknown one', async () => {
    const f = fake();
    followTradingLock(f.api, () => {
      throw new Error('handler');
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(() => f.emit(st({ locked: false }))).not.toThrow();
    expect(() => f.emit(bad({ locked: 'x' }))).not.toThrow();
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(2);
  });

  it('a known state cancels the waiting retry', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    followTradingLock(f.api, () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    f.emit(st({ locked: false }));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_CAP_MS * 2);
    expect(f.stateCalls).toBe(1);
  });

  it('a known state resets the retry wait to 1 s', async () => {
    const f = fake({ impl: () => Promise.resolve(null) });
    followTradingLock(f.api, () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS * 2);
    expect(f.stateCalls).toBe(3);
    // The next wait would be 4 s. A known state, then an unknown one, starts again from 1 s.
    f.emit(st({ locked: false }));
    f.emit(bad({ locked: 'x' }));
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(4);
  });

  it('shows only the newest read when two overlap, even if the older answers last', async () => {
    const resolvers: Array<(s: TradingLockState | null) => void> = [];
    const f = fake({ impl: () => new Promise((r) => resolvers.push(r)) });
    const seen: TradingLockState[] = [];
    followTradingLock(f.api, (s) => seen.push(s), f.focusSubscribe);
    f.focus();
    expect(resolvers.length).toBe(2);
    resolvers[1]!(st({ locked: true }));
    await vi.advanceTimersByTimeAsync(0);
    resolvers[0]!(st({ locked: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([st({ locked: true })]);
  });

  it('retries a read that never settles, and ignores its stale answer when it does settle', async () => {
    const stale: Array<(s: TradingLockState | null) => void> = [];
    let n = 0;
    const f = fake({ impl: () => (++n === 1 ? new Promise((r) => stale.push(r)) : Promise.resolve(st({ locked: false }))) });
    const seen: TradingLockState[] = [];
    followTradingLock(f.api, (s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stateCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(LOCK_RETRY_FIRST_MS);
    expect(f.stateCalls).toBe(2);
    expect(seen).toEqual([st({ locked: false })]);
    stale[0]!(st({ locked: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([st({ locked: false })]);
  });
});
