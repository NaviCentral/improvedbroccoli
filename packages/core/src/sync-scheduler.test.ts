import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncResult } from './catalog-sync';
import { SyncScheduler } from './sync-scheduler';

const result: SyncResult = { kind: 'incremental', markets: 1, events: 0, series: 0, stale: 0, resolved: 0, guarded: false, seconds: 0.1 };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function harness(opts: { ready?: () => boolean; run?: () => Promise<SyncResult> } = {}) {
  const run = vi.fn(opts.run ?? (async () => result));
  const results: SyncResult[] = [];
  const failures: { message: string; retryInMs: number }[] = [];
  const sched = new SyncScheduler({
    run,
    isReady: opts.ready ?? (() => true),
    onResult: (r) => results.push(r),
    onFailure: (e, retryInMs) => failures.push({ message: e.message, retryInMs }),
    intervalMs: 1000,
    retryBaseMs: 100,
    maxRetryMs: 400,
    waitMs: 50,
  });
  return { sched, run, results, failures };
}

describe('SyncScheduler', () => {
  it('runs at once, then on the interval', async () => {
    const { sched, run, results } = harness();
    sched.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    sched.stop();
  });

  it('retries a failure sooner, with a doubling delay up to a cap, and resets after a success', async () => {
    let n = 0;
    const { sched, failures, results } = harness({
      run: async () => {
        n++;
        if (n <= 4) throw new Error(`boom ${n}`);
        return result;
      },
    });
    sched.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(failures.map((f) => f.retryInMs)).toEqual([100]);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(400);
    expect(failures.map((f) => f.retryInMs)).toEqual([100, 200, 400, 400]); // capped
    await vi.advanceTimersByTimeAsync(400);
    expect(results).toHaveLength(1);
    expect(failures[0]?.message).toBe('boom 1');

    // After the success the next run is a full interval away, and a new failure starts the delays over.
    n = 0;
    await vi.advanceTimersByTimeAsync(1000);
    expect(failures.at(-1)?.retryInMs).toBe(100);
    sched.stop();
  });

  it('waits, without running, while storage is down, and runs once it is up', async () => {
    let up = false;
    const { sched, run } = harness({ ready: () => up });
    sched.start();
    await vi.advanceTimersByTimeAsync(500);
    expect(run).not.toHaveBeenCalled();
    up = true;
    await vi.advanceTimersByTimeAsync(50);
    expect(run).toHaveBeenCalledTimes(1);
    sched.stop();
  });

  it('does nothing after stop, even with a run in flight', async () => {
    let finish!: () => void;
    const { sched, run, results } = harness({
      run: () => new Promise<SyncResult>((resolve) => (finish = () => resolve(result))),
    });
    sched.start();
    await vi.advanceTimersByTimeAsync(0);
    sched.stop();
    finish();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1); // the finished run is still reported, nothing is scheduled after it
  });

  it('aborts a run in progress when stopped, and does not report that as a failure or retry it', async () => {
    let signal!: AbortSignal;
    const { sched, run, failures, results } = harness({
      run: ((s: AbortSignal) => {
        signal = s;
        return new Promise<SyncResult>((_resolve, reject) => s.addEventListener('abort', () => reject(new Error('catalog sync aborted'))));
      }) as unknown as () => Promise<SyncResult>,
    });
    sched.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(false);
    sched.stop();
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failures).toEqual([]); // an abort at shutdown is not a failed sync
    expect(results).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1); // and nothing retries it
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a restarted scheduler a fresh signal', async () => {
    const signals: AbortSignal[] = [];
    const { sched } = harness({
      run: ((s: AbortSignal) => {
        signals.push(s);
        return Promise.resolve(result);
      }) as unknown as () => Promise<SyncResult>,
    });
    sched.start();
    await vi.advanceTimersByTimeAsync(0);
    sched.stop();
    sched.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    sched.stop();
  });

  it('ignores a second start', async () => {
    const { sched, run } = harness();
    sched.start();
    sched.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    sched.stop();
  });
});
