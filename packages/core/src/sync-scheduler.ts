/**
 * Runs the catalog sync in the background: once at startup, then on an
 * interval. A failure retries sooner, with a growing delay, and a run is
 * skipped (and retried soon) while storage is down.
 */
import type { SyncResult } from './catalog-sync';

export interface SchedulerOptions {
  /** Runs one sync. `signal` is aborted when the scheduler is stopped, so a sync that is running ends too. */
  run: (signal: AbortSignal) => Promise<SyncResult>;
  /** Whether storage is up; a run is skipped while it isn't. */
  isReady: () => boolean;
  onResult?: (r: SyncResult) => void;
  onFailure?: (error: Error, retryInMs: number) => void;
  /** Time between successful runs. Default 15 minutes. */
  intervalMs?: number;
  /** First retry delay after a failure, doubling up to `maxRetryMs`. Default 30 s. */
  retryBaseMs?: number;
  /** Default 15 minutes. */
  maxRetryMs?: number;
  /** How soon to look again while storage is down. Default 5 s. */
  waitMs?: number;
}

export class SyncScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private controller = new AbortController();
  private failures = 0;
  private readonly o: Required<Pick<SchedulerOptions, 'intervalMs' | 'retryBaseMs' | 'maxRetryMs' | 'waitMs'>> &
    SchedulerOptions;

  constructor(opts: SchedulerOptions) {
    this.o = {
      ...opts,
      intervalMs: opts.intervalMs ?? 15 * 60_000,
      retryBaseMs: opts.retryBaseMs ?? 30_000,
      maxRetryMs: opts.maxRetryMs ?? 15 * 60_000,
      waitMs: opts.waitMs ?? 5_000,
    };
  }

  /** Starts with an immediate run. Calling it again while running does nothing. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.controller = new AbortController();
    this.schedule(0);
  }

  /** Stops for good (until `start`): no later run, and a run in progress is aborted. */
  stop(): void {
    this.stopped = true;
    this.controller.abort();
    clearTimeout(this.timer);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), delayMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (!this.o.isReady()) return this.schedule(this.o.waitMs);
    try {
      const result = await this.o.run(this.controller.signal);
      this.failures = 0;
      this.o.onResult?.(result);
      this.schedule(this.o.intervalMs);
    } catch (err) {
      if (this.stopped) return; // aborted by stop(): not a failure to report or retry
      this.failures += 1;
      const retryIn = Math.min(this.o.maxRetryMs, this.o.retryBaseMs * 2 ** (this.failures - 1));
      this.o.onFailure?.(err instanceof Error ? err : new Error(String(err)), retryIn);
      this.schedule(retryIn);
    }
  }
}
