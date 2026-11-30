import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startHeartbeat } from './heartbeat';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('startHeartbeat', () => {
  it('reports about 100 ticks per 10 s, with no long gap, when nothing throttles it', async () => {
    const lines: string[] = [];
    const stop = startHeartbeat({ report: (l) => lines.push(l), now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^heartbeat: (99|100) ticks of 100 ms in 10\.0 s \(expected about 100\), longest gap 100 ms$/);
    stop();
  });

  it('shows a throttled process: fewer ticks and a long gap', async () => {
    const lines: string[] = [];
    // A clock that jumps 2 s in the middle of the window, as if the process had been frozen.
    let skew = 0;
    const stop = startHeartbeat({ report: (l) => lines.push(l), now: () => Date.now() + skew });
    await vi.advanceTimersByTimeAsync(5000);
    skew = 2000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(lines[0]).toMatch(/longest gap 2100 ms/);
    stop();
  });

  it('starts a fresh window after each report', async () => {
    const lines: string[] = [];
    const stop = startHeartbeat({ report: (l) => lines.push(l), now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^heartbeat: (99|100) ticks/);
    stop();
  });

  it('stops cleanly, and carries no data in what it reports', async () => {
    const lines: string[] = [];
    const stop = startHeartbeat({ report: (l) => lines.push(l), now: () => Date.now() });
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
