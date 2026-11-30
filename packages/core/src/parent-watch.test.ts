import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchParent } from './parent-watch';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const gone = () => Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });

describe('watchParent', () => {
  it('does nothing while the parent is there', async () => {
    const onGone = vi.fn();
    const stop = watchParent({ parentPid: 123, onGone, probe: () => undefined });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onGone).not.toHaveBeenCalled();
    stop();
  });

  it('ends the core, once, within the interval after the parent disappears', async () => {
    const onGone = vi.fn();
    let alive = true;
    watchParent({
      parentPid: 123,
      onGone,
      probe: () => {
        if (!alive) throw gone();
      },
    });
    await vi.advanceTimersByTimeAsync(4000);
    alive = false;
    await vi.advanceTimersByTimeAsync(1999);
    expect(onGone).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(onGone).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not mistake a permission error for a missing process', async () => {
    const onGone = vi.fn();
    watchParent({
      parentPid: 123,
      onGone,
      probe: () => {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      },
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onGone).not.toHaveBeenCalled();
  });

  it('can be stopped', async () => {
    const onGone = vi.fn();
    const stop = watchParent({ parentPid: 1, onGone, probe: () => { throw gone(); } });
    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onGone).not.toHaveBeenCalled();
  });

  it('finds this very process alive by default (the real probe)', async () => {
    const onGone = vi.fn();
    const stop = watchParent({ parentPid: process.pid, onGone, intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(onGone).not.toHaveBeenCalled();
    stop();
  });
});
