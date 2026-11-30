import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Priority, TokenBucket } from './rate-limiter';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('TokenBucket', () => {
  it('lets a full bucket through at once', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 100 }); // capacity 100
    const done: number[] = [];
    for (let i = 0; i < 10; i++) void bucket.acquire(10).then(() => done.push(i));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveLength(10);
  });

  it('then paces requests at the refill rate', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 100 });
    const done: number[] = [];
    for (let i = 0; i < 12; i++) void bucket.acquire(10).then(() => done.push(i));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveLength(10); // the burst
    await vi.advanceTimersByTimeAsync(99);
    expect(done).toHaveLength(10); // 10 tokens need 100 ms
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveLength(11);
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toHaveLength(12);
  });

  it('never exceeds its rate over a long run', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 100 });
    let granted = 0;
    for (let i = 0; i < 200; i++) void bucket.acquire(10).then(() => granted++);
    await vi.advanceTimersByTimeAsync(5000);
    // 5 s at 100 tokens/s plus the 100-token burst = 600 tokens = 60 requests.
    expect(granted).toBeLessThanOrEqual(60);
    expect(granted).toBeGreaterThanOrEqual(59);
  });

  it('serves interactive work before background work', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 }); // capacity 10: one request at a time
    const order: string[] = [];
    void bucket.acquire(10, Priority.Background).then(() => order.push('first'));
    await vi.advanceTimersByTimeAsync(0); // drains the bucket
    void bucket.acquire(10, Priority.Background).then(() => order.push('background'));
    void bucket.acquire(10, Priority.Interactive).then(() => order.push('interactive'));
    await vi.advanceTimersByTimeAsync(2500);
    expect(order).toEqual(['first', 'interactive', 'background']);
  });

  it("serves the order path's reads before interactive and background work that came first", async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 }); // capacity 10: one request at a time
    const order: string[] = [];
    void bucket.acquire(10, Priority.Background).then(() => order.push('first'));
    await vi.advanceTimersByTimeAsync(0); // drains the bucket
    void bucket.acquire(10, Priority.Background).then(() => order.push('background'));
    void bucket.acquire(10, Priority.Interactive).then(() => order.push('interactive'));
    void bucket.acquire(10, Priority.Interactive).then(() => order.push('interactive 2'));
    void bucket.acquire(10, Priority.Orders).then(() => order.push('orders'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(order).toEqual(['first', 'orders', 'interactive', 'interactive 2', 'background']);
  });

  it('keeps first-come order within a priority', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 });
    const order: number[] = [];
    for (let i = 0; i < 4; i++) void bucket.acquire(10).then(() => order.push(i));
    await vi.advanceTimersByTimeAsync(5000);
    expect(order).toEqual([0, 1, 2, 3]);
  });

  it('refuses a cost larger than the bucket, and a non-positive cost', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 });
    await expect(bucket.acquire(11)).rejects.toBeInstanceOf(RangeError);
    await expect(bucket.acquire(0)).rejects.toBeInstanceOf(RangeError);
  });

  it('rejects a non-positive rate', () => {
    expect(() => new TokenBucket({ tokensPerSecond: 0 })).toThrow(RangeError);
  });
});

describe('TokenBucket with a caller that stops waiting (the signal of acquire)', () => {
  /** What an acquire did, noted as it settles. */
  function track(p: Promise<void>, log: string[], name: string): void {
    p.then(
      () => log.push(`${name} granted`),
      (e: unknown) => log.push(`${name} rejected ${(e as Error).name}`),
    );
  }

  it('rejects at once for a signal aborted already: nothing is queued and no token is taken', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 }); // capacity 10: one request at a time
    const log: string[] = [];
    const ac = new AbortController();
    ac.abort();
    track(bucket.acquire(10, Priority.Interactive, ac.signal), log, 'aborted');
    track(bucket.acquire(10), log, 'later');
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['aborted rejected AbortError', 'later granted']); // the full bucket was still there for the later one
  });

  it("rejects with the signal's own reason", async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 });
    const reason = new Error('the panel moved on');
    const ac = new AbortController();
    ac.abort(reason);
    await expect(bucket.acquire(10, Priority.Interactive, ac.signal)).rejects.toBe(reason);
    void bucket.acquire(10); // drains the bucket
    const ac2 = new AbortController();
    const waiting = bucket.acquire(10, Priority.Interactive, ac2.signal);
    ac2.abort(reason);
    await expect(waiting).rejects.toBe(reason);
  });

  it('removes a waiter aborted in the queue: it takes no tokens, and those behind it are served as if it had never queued', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 }); // capacity 10: a request needs a whole second's budget
    const log: string[] = [];
    track(bucket.acquire(10), log, 'first');
    await vi.advanceTimersByTimeAsync(0); // drains the bucket
    const ac = new AbortController();
    track(bucket.acquire(10, Priority.Interactive, ac.signal), log, 'aborted');
    track(bucket.acquire(10), log, 'second');
    track(bucket.acquire(10), log, 'third');
    await vi.advanceTimersByTimeAsync(500);
    ac.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['first granted', 'aborted rejected AbortError']); // it left at once, not at the head of the queue
    await vi.advanceTimersByTimeAsync(499);
    expect(log).toHaveLength(2); // the second's tokens come 1 s after the first's (500 ms are already saved up), not before
    await vi.advanceTimersByTimeAsync(1);
    expect(log).toEqual(['first granted', 'aborted rejected AbortError', 'second granted']); // 1 s after the first, not 2 s
    await vi.advanceTimersByTimeAsync(1000);
    expect(log).toEqual(['first granted', 'aborted rejected AbortError', 'second granted', 'third granted']); // 2 s after the first, not 3 s
  });

  it('removes an aborted waiter from the middle of the queue and keeps the others in their order', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 });
    const log: string[] = [];
    void bucket.acquire(10);
    await vi.advanceTimersByTimeAsync(0);
    const ac = new AbortController();
    track(bucket.acquire(10, Priority.Background), log, 'background');
    track(bucket.acquire(10, Priority.Interactive), log, 'interactive 1');
    track(bucket.acquire(10, Priority.Interactive, ac.signal), log, 'aborted');
    track(bucket.acquire(10, Priority.Interactive), log, 'interactive 2');
    ac.abort();
    await vi.advanceTimersByTimeAsync(3000);
    expect(log).toEqual(['aborted rejected AbortError', 'interactive 1 granted', 'interactive 2 granted', 'background granted']);
  });

  it('does not disturb a waiter whose signal fires after it was granted', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 });
    const log: string[] = [];
    const ac = new AbortController();
    track(bucket.acquire(10, Priority.Interactive, ac.signal), log, 'granted');
    await vi.advanceTimersByTimeAsync(0);
    ac.abort();
    track(bucket.acquire(10), log, 'next');
    await vi.advanceTimersByTimeAsync(1000);
    expect(log).toEqual(['granted granted', 'next granted']);
  });

  it('leaves no timer running when the only waiter is aborted', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 });
    void bucket.acquire(10);
    await vi.advanceTimersByTimeAsync(0);
    const ac = new AbortController();
    const waiting = bucket.acquire(10, Priority.Interactive, ac.signal).catch(() => undefined);
    expect(vi.getTimerCount()).toBe(1);
    ac.abort();
    await waiting;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('serves a request without a signal as before', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 10 });
    const log: string[] = [];
    for (let i = 0; i < 3; i++) track(bucket.acquire(10), log, String(i));
    await vi.advanceTimersByTimeAsync(2000);
    expect(log).toEqual(['0 granted', '1 granted', '2 granted']);
  });
});

describe('TokenBucket adapting to throttling', () => {
  it('halves the rate each time Kalshi throttles, down to a floor', () => {
    const bucket = new TokenBucket({ tokensPerSecond: 100, minTokensPerSecond: 20 });
    expect(bucket.currentRate).toBe(100);
    bucket.throttled();
    expect(bucket.currentRate).toBe(50);
    bucket.throttled();
    expect(bucket.currentRate).toBe(25);
    bucket.throttled();
    expect(bucket.currentRate).toBe(20); // the floor
    bucket.throttled();
    expect(bucket.currentRate).toBe(20);
  });

  it('defaults the floor to a tenth of the maximum', () => {
    const bucket = new TokenBucket({ tokensPerSecond: 100 });
    for (let i = 0; i < 10; i++) bucket.throttled();
    expect(bucket.currentRate).toBe(10);
  });

  it('paces at the slower rate afterwards, with no saved-up burst', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 100 });
    bucket.throttled(); // 50 tokens a second, bucket emptied
    const done: number[] = [];
    for (let i = 0; i < 4; i++) void bucket.acquire(10).then(() => done.push(i));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveLength(0); // nothing is left over from before
    await vi.advanceTimersByTimeAsync(200); // 10 tokens at 50 a second
    expect(done).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(done).toHaveLength(4);
  });

  it('does not let a slowed bucket burst at full speed after a quiet spell', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 100 });
    bucket.throttled(); // 50 a second
    await vi.advanceTimersByTimeAsync(10_000); // a long quiet spell refills it...
    const done: number[] = [];
    for (let i = 0; i < 10; i++) void bucket.acquire(10).then(() => done.push(i));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveLength(5); // ...but only to 1 s of the SLOWED rate (50 tokens), not 100
  });

  it('re-times a request that is already waiting when throttled', async () => {
    const bucket = new TokenBucket({ tokensPerSecond: 100 });
    for (let i = 0; i < 10; i++) void bucket.acquire(10); // drains the bucket
    const done: number[] = [];
    void bucket.acquire(10).then(() => done.push(1)); // would wait 100 ms at 100 a second
    await vi.advanceTimersByTimeAsync(50);
    bucket.throttled(); // now 50 a second and an emptied bucket: 200 ms from now
    await vi.advanceTimersByTimeAsync(150);
    expect(done).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60);
    expect(done).toHaveLength(1);
  });

  it('recovers slowly on success, never above the maximum', () => {
    const bucket = new TokenBucket({ tokensPerSecond: 100 });
    bucket.throttled();
    expect(bucket.currentRate).toBe(50);
    for (let i = 0; i < 10; i++) bucket.succeeded();
    expect(bucket.currentRate).toBeCloseTo(55, 5); // +0.5 a success
    for (let i = 0; i < 1000; i++) bucket.succeeded();
    expect(bucket.currentRate).toBe(100);
  });
});

describe('TokenBucket with a low maximum', () => {
  it('can still pay for a request after the rate has fallen to its floor', async () => {
    // A maximum of 50 tokens a second gives a floor of 5, but a request costs 10: the bucket must still be able to hold 10.
    const bucket = new TokenBucket({ tokensPerSecond: 50 });
    for (let i = 0; i < 5; i++) bucket.throttled();
    expect(bucket.currentRate).toBe(5);
    let paid = false;
    void bucket.acquire(10).then(() => (paid = true));
    await vi.advanceTimersByTimeAsync(2100); // 10 tokens at 5 a second
    expect(paid).toBe(true);
  });
});
