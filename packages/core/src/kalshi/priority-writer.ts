/**
 * The write bucket: one budget shared by every Kalshi order write (docs/order-entry.md, "The write bucket").
 *
 * Kalshi's Basic tier allows 100 write tokens a second, with a 1 s bucket and no burst above it. An order costs 10 tokens, a single
 * cancel 2, and a batch cancel 2 per order. A 429 carries no Retry-After. Waiting writes go by priority (the kill switch's, then
 * cancels, then orders), first come first served within one, and the head of the queue waits for its tokens even when a cheaper
 * write behind it could go (strict order, as `rate-limiter.ts` does for reads).
 *
 * The rate adapts as `rate-limiter.ts` does: a 429 halves it (floor a tenth) and empties the bucket, and each `succeeded()` call
 * (the order client makes one after a 2xx answer; a run that resolves says nothing, since a 429 or a 5xx resolves too) raises it
 * by 0.5% of the full rate, up to the full rate.
 *
 * Pure of Electron and of any clock but the injected one (`now`, `setTimer`, `clearTimer`), so tests run on a fake clock.
 */

export type WritePriority = 'kill' | 'cancel' | 'order';

export const BASIC_WRITE_TOKENS_PER_SECOND = 100;

export interface PriorityWriter {
  /** Runs `task` once `cost` write tokens are available. Waiting tasks go by priority (kill, then cancel, then order), first come first served within one.
   *  Rejects at once (Error 'the write is larger than the budget') when cost exceeds the bucket's capacity, or (Error 'the writer is stopped') after stop(). */
  run<T>(priority: WritePriority, cost: number, task: () => Promise<T>): Promise<T>;
  /** A 429 came back: halve the refill rate (floor: a tenth of it) and empty the bucket; the rate climbs back by `succeeded()` calls. */
  throttled(): void;
  /** A write got a 2xx answer: raise the refill rate by 0.5% of the full rate, up to the full rate. The caller says so, because a task
   *  resolves with the wire answer (a 429 or a 5xx too), so the writer can't tell a good run from a bad one. Does nothing after stop(). */
  succeeded(): void;
  /** The most tokens one run can cost (the bucket's size). */
  capacity(): number;
  /** Rejects every waiting task with 'the writer is stopped', and every later run. */
  stop(): void;
}

export interface PriorityWriterOptions {
  /** The full refill rate, and the bucket's size (one second of it). */
  tokensPerSecond: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

const RANK: Record<WritePriority, number> = { kill: 0, cancel: 1, order: 2 };

interface Waiter {
  cost: number;
  rank: number;
  seq: number;
  task: () => Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

export function createPriorityWriter(o: PriorityWriterOptions): PriorityWriter {
  if (!(o.tokensPerSecond > 0) || !Number.isFinite(o.tokensPerSecond)) throw new RangeError('tokensPerSecond must be positive');
  const maxRate = o.tokensPerSecond;
  const minRate = maxRate / 10;
  const capacity = maxRate; // one second of the full rate
  const now = o.now ?? Date.now;
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.(); // a waiting timer shouldn't keep the process alive by itself
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));

  let rate = maxRate;
  let tokens = capacity;
  let last = now();
  let seq = 0;
  let stopped = false;
  let timer: { id: unknown } | undefined;
  let waiters: Waiter[] = [];

  const refill = (): void => {
    const t = now();
    const elapsed = Math.max(0, t - last) / 1000; // a clock that steps back gives nothing, and takes nothing
    last = t; // and is followed from where it is now, so a step back is not waited out
    // The bucket holds one second of the CURRENT rate, so a slowed bucket can't burst at full speed. It must still be able
    // to hold the cost of the request at the head of the queue, or that request could never be paid for once the rate fell.
    const cap = Math.max(rate, waiters[0]?.cost ?? 0);
    tokens = Math.min(cap, tokens + elapsed * rate);
  };

  const clear = (): void => {
    if (!timer) return;
    const held = timer;
    timer = undefined;
    try {
      clearTimer(held.id);
    } catch {
      // a timer that can't be cleared fires on a queue that is re-checked anyway
    }
  };

  const start = (w: Waiter): void => {
    let p: Promise<unknown>;
    try {
      p = Promise.resolve(w.task());
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then(
      (v) => w.resolve(v),
      (e) => w.reject(e),
    );
  };

  const pump = (): void => {
    clear();
    if (stopped) return;
    refill();
    // Strict priority order: the head waits even if a cheaper write behind it could go.
    while (waiters.length > 0) {
      const head = waiters[0]!;
      if (tokens < head.cost) break;
      tokens -= head.cost;
      waiters.shift();
      start(head);
      if (stopped) return;
    }
    const head = waiters[0];
    if (head && !timer) {
      const waitMs = Math.max(1, Math.ceil(((head.cost - tokens) / rate) * 1000));
      const held: { id: unknown } = { id: undefined };
      timer = held;
      try {
        held.id = setTimer(() => {
          if (timer === held) timer = undefined;
          pump();
        }, waitMs);
      } catch (e) {
        timer = undefined;
        // without a timer nothing would wake the queue: fail the waiting writes instead of leaving them hanging
        const failed = waiters;
        waiters = [];
        for (const w of failed) w.reject(e);
      }
    }
  };

  return {
    run<T>(priority: WritePriority, cost: number, task: () => Promise<T>): Promise<T> {
      if (stopped) return Promise.reject(new Error('the writer is stopped'));
      if (typeof cost !== 'number' || !(cost > 0) || !Number.isFinite(cost)) {
        return Promise.reject(new RangeError(`the write cost ${String(cost)} is not a positive number`));
      }
      if (cost > capacity) return Promise.reject(new Error('the write is larger than the budget'));
      return new Promise<T>((resolve, reject) => {
        waiters.push({ cost, rank: RANK[priority], seq: seq++, task, resolve: resolve as (v: unknown) => void, reject });
        waiters.sort((a, b) => a.rank - b.rank || a.seq - b.seq);
        pump();
      });
    },

    throttled(): void {
      if (stopped) return;
      refill();
      rate = Math.max(minRate, rate / 2);
      tokens = 0; // nothing saved up from before the warning
      if (waiters.length > 0) pump(); // re-time the wait at the slower rate
    },

    succeeded(): void {
      if (stopped) return;
      rate = Math.min(maxRate, rate + maxRate * 0.005);
    },

    capacity(): number {
      return capacity;
    },

    stop(): void {
      stopped = true;
      clear();
      const failed = waiters;
      waiters = [];
      for (const w of failed) w.reject(new Error('the writer is stopped'));
    },
  };
}
