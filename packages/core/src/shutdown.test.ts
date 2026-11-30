import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShutdown } from './shutdown';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function parts(over: Partial<Parameters<typeof createShutdown>[0]> = {}) {
  const calls: string[] = [];
  return {
    calls,
    p: {
      stopChannel: () => void calls.push('channel'),
      stopScheduler: () => void calls.push('scheduler'),
      stopStorage: async () => void calls.push('storage'),
      ...over,
    },
  };
}

describe('createShutdown', () => {
  it('stops the channel and the scheduler, then closes storage', async () => {
    const { calls, p } = parts();
    await createShutdown(p)();
    expect(calls).toEqual(['channel', 'scheduler', 'storage']);
  });

  it('does everything once however many times it is asked, and every caller gets the same answer', async () => {
    const { calls, p } = parts();
    const shutdown = createShutdown(p);
    const a = shutdown();
    const b = shutdown();
    expect(b).toBe(a);
    await a;
    await shutdown(); // and again afterwards (a second shutdown message, a session end during a quit)
    expect(calls).toEqual(['channel', 'scheduler', 'storage']);
  });

  it('still closes storage when an earlier step throws', async () => {
    const { calls, p } = parts({
      stopChannel: () => {
        throw new Error('channel failed');
      },
    });
    await createShutdown(p)();
    expect(calls).toEqual(['scheduler', 'storage']);
  });

  it('still finishes when storage rejects, or throws at once', async () => {
    await expect(createShutdown(parts({ stopStorage: () => Promise.reject(new Error('disk')) }).p)()).resolves.toBeUndefined();
    await expect(
      createShutdown(
        parts({
          stopStorage: () => {
            throw new Error('sync failure');
          },
        }).p,
      )(),
    ).resolves.toBeUndefined();
  });

  it('gives up on storage that never closes, after the timeout, so main is never kept waiting on a wedged worker', async () => {
    const { p } = parts({ stopStorage: () => new Promise<void>(() => undefined) });
    let finished = false;
    void createShutdown({ ...p, timeoutMs: 1000 })().then(() => (finished = true));
    await vi.advanceTimersByTimeAsync(999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(finished).toBe(true);
  });

  it('does not leave its timeout running once storage has closed', async () => {
    const { p } = parts();
    await createShutdown(p)();
    expect(vi.getTimerCount()).toBe(0);
  });
});
