/**
 * Token-bucket rate limiter.
 *
 * Kalshi bills most requests 10 tokens against a per-second budget. Every REST
 * call goes through one of these. Waiting requests are served by priority
 * (the order path's own reads, then interactive work, then background backfill),
 * then first come, first served.
 *
 * Kalshi documents no budget for unauthenticated requests. Measured on 2026-11-06,
 * small requests ran clean at 12 a second, while 1,000-row market pages were throttled
 * (429) above roughly 5 to 6 a second. So the rate adapts: it halves whenever Kalshi
 * answers 429 and creeps back up on success, between a floor and the configured maximum.
 */

export enum Priority {
  /**
   * The order path's own reads (the gateway's checks, the never-flip guard, the Close, the ticket, the kill switch's sweep): served
   * before everything else, so an order's checks never wait behind what the panels read, however many are open.
   */
  Orders = -1,
  /** Whatever the owner is looking at right now. */
  Interactive = 0,
  /** Catalog refreshes and backfill. */
  Background = 1,
}

export interface RateLimiter {
  /**
   * Resolves once `cost` tokens have been taken from the bucket. With a `signal`, a caller that stops waiting: the call rejects with the
   * signal's reason, at once if it was aborted already, and a request still waiting in the queue gives up its place and takes no tokens.
   */
  acquire(cost: number, priority?: Priority, signal?: AbortSignal): Promise<void>;
  /** Kalshi answered 429: slow down. */
  throttled?(): void;
  /** A request succeeded: speed back up, gently. */
  succeeded?(): void;
}

export interface TokenBucketOptions {
  /** Tokens added per second. */
  tokensPerSecond: number;
  /** Bucket size in seconds of budget. Kalshi's Basic write bucket is 1 second. Default 1. */
  burstSeconds?: number;
  /** The rate never falls below this after throttling. Default a tenth of `tokensPerSecond`. */
  minTokensPerSecond?: number;
}

interface Waiter {
  cost: number;
  priority: Priority;
  seq: number;
  /** Grants the waiter (and stops listening for its abort). The drain calls it once the tokens are taken. */
  resolve: () => void;
}

export class TokenBucket implements RateLimiter {
  private readonly maxRate: number;
  private readonly minRate: number;
  private readonly burstSeconds: number;
  private rate: number;
  /** The largest cost a request may have: the bucket at full speed. */
  private readonly capacity: number;
  private tokens: number;
  private last: number;
  private seq = 0;
  private readonly waiters: Waiter[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(opts: TokenBucketOptions) {
    if (!(opts.tokensPerSecond > 0)) throw new RangeError('tokensPerSecond must be positive');
    this.maxRate = opts.tokensPerSecond;
    this.rate = opts.tokensPerSecond;
    this.minRate = Math.min(this.maxRate, opts.minTokensPerSecond ?? this.maxRate / 10);
    this.burstSeconds = opts.burstSeconds ?? 1;
    this.capacity = this.maxRate * this.burstSeconds;
    this.tokens = this.capacity;
    this.last = Date.now();
  }

  acquire(cost: number, priority: Priority = Priority.Interactive, signal?: AbortSignal): Promise<void> {
    if (!(cost > 0) || cost > this.capacity) {
      return Promise.reject(new RangeError(`cost ${cost} is outside 0..${this.capacity}`));
    }
    // Stopped already: nothing is queued and no token is taken.
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        cost,
        priority,
        seq: this.seq++,
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      // Stopped while waiting: the waiter leaves the queue (it neither takes tokens nor holds up those behind it), and the wait is
      // re-timed for whoever is now at the head.
      const onAbort = (): void => {
        const i = this.waiters.indexOf(waiter);
        if (i < 0) return;
        this.waiters.splice(i, 1);
        reject(signal!.reason);
        this.drain();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
      this.waiters.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      this.drain();
    });
  }

  /** The rate right now, in tokens per second. */
  get currentRate(): number {
    return this.rate;
  }

  throttled(): void {
    this.refill();
    this.rate = Math.max(this.minRate, this.rate / 2);
    this.tokens = 0; // nothing saved up from before the warning
    if (this.waiters.length > 0) this.drain(); // re-time the wait at the slower rate
  }

  succeeded(): void {
    this.rate = Math.min(this.maxRate, this.rate + this.maxRate * 0.005);
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = Math.max(0, now - this.last) / 1000;
    this.last = now;
    // The bucket holds `burstSeconds` of the CURRENT rate, so a slowed bucket can't burst at full speed. It
    // must always be able to hold the cost of the request at the head of the queue, or that request could
    // never be paid for once the rate has fallen far enough.
    const cap = Math.max(this.rate * this.burstSeconds, this.waiters[0]?.cost ?? 0);
    this.tokens = Math.min(cap, this.tokens + elapsed * this.rate);
  }

  private drain(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.refill();
    // Strict priority order: the head waits even if a cheaper request behind it could go.
    while (this.waiters.length > 0) {
      const head = this.waiters[0]!;
      if (this.tokens < head.cost) break;
      this.tokens -= head.cost;
      this.waiters.shift();
      head.resolve();
    }
    const head = this.waiters[0];
    if (head) {
      const waitMs = Math.ceil(((head.cost - this.tokens) / this.rate) * 1000);
      this.timer = setTimeout(() => this.drain(), Math.max(1, waitMs));
      // A waiting timer shouldn't keep the process alive by itself. (A bare script that only awaits
      // acquire() must hold the event loop open some other way; the core always does.)
      this.timer.unref?.();
    }
  }
}
