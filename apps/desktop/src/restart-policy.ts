/**
 * How a crashed process is restarted: a growing delay, and giving up after repeated crashes in a short time (docs/desktop.md, "Core supervision").
 */
export interface RestartPolicyOptions {
  /** Delays before the 1st, 2nd, 3rd... restart; the last one repeats. Default 1 s, 2 s, 4 s. */
  backoffMs?: readonly number[];
  /** Give up after this many restarts inside `windowMs`. Default 3. */
  maxRestarts?: number;
  /** Default 60 s. */
  windowMs?: number;
  /** Milliseconds. Injectable for tests. */
  now?: () => number;
}

export type RestartDecision = { action: 'restart'; delayMs: number } | { action: 'give-up' };

export class RestartPolicy {
  private readonly backoffMs: readonly number[];
  private readonly maxRestarts: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private restarts: number[] = [];

  constructor(opts: RestartPolicyOptions = {}) {
    // Defaults are applied per field, so an explicit `undefined` can't switch a limit off.
    this.backoffMs = opts.backoffMs ?? [1000, 2000, 4000];
    this.maxRestarts = opts.maxRestarts ?? 3;
    this.windowMs = opts.windowMs ?? 60_000;
    this.now = opts.now ?? Date.now;
  }

  /** A process died unexpectedly: restart it (after what delay), or stop trying. */
  next(): RestartDecision {
    const now = this.now();
    this.restarts = this.restarts.filter((t) => now - t < this.windowMs);
    if (this.restarts.length >= this.maxRestarts) return { action: 'give-up' };
    const delayMs = this.backoffMs[Math.min(this.restarts.length, this.backoffMs.length - 1)] ?? 1000;
    this.restarts.push(now);
    return { action: 'restart', delayMs };
  }
}
