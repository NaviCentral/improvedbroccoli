/**
 * Keeps the storage worker alive: starts it, and if it dies, restarts it with a
 * growing delay, giving up after repeated deaths in a short time (the same shape
 * as main's supervision of the core).
 *
 * `api` always points at the current worker. While none is running, calls
 * reject with "storage is unavailable"; callers retry later.
 */
import type { DataEnvironment } from './store';
import { methodsFor, StorageClient, type AsyncApi, type MigrationReport, type StartOptions, type StorageRole, type StoreApi } from './rpc';

export type SupervisorEvent =
  | {
      type: 'ready';
      schemaVersion: number;
      restarts: number;
      /** What this start migrated, if anything (`describeMigration` in rpc.ts makes the log line). */
      migration?: MigrationReport;
    }
  | { type: 'died'; error: string }
  | { type: 'restarting'; inMs: number }
  | { type: 'gave-up'; error: string };

type StartFn = (
  workerPath: string,
  dataDir: string,
  environment: DataEnvironment,
  opts: StartOptions,
) => Promise<{ client: StorageClient; schemaVersion: number; migration?: MigrationReport }>;

export interface SupervisorOptions {
  workerPath: string;
  dataDir: string;
  /** The environment the data folder holds; the store refuses a file that records the other one. */
  environment: DataEnvironment;
  /** Which worker this supervises. Default: one worker that does both. */
  role?: StorageRole;
  onEvent?: (event: SupervisorEvent) => void;
  /** Delays before the 1st, 2nd, 3rd... restart; the last one repeats. Default 1 s, 2 s, 4 s. */
  backoffMs?: readonly number[];
  /** Give up after this many restarts inside `windowMs`. Default 3 in 60 s. */
  maxRestarts?: number;
  windowMs?: number;
  /** Injectable for tests. */
  startClient?: StartFn;
}

export class StorageSupervisor {
  readonly api: AsyncApi<StoreApi>;
  private client: StorageClient | undefined;
  private stopped = false;
  private gaveUp = false;
  private restartTimes: number[] = [];
  /** Starts that failed since the last worker came up. */
  private failedStarts = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly opts: Required<Omit<SupervisorOptions, 'onEvent' | 'role'>> & Pick<SupervisorOptions, 'onEvent' | 'role'>;

  constructor(opts: SupervisorOptions) {
    // Defaults are applied per field, so an explicit `undefined` can't switch a limit off.
    this.opts = {
      workerPath: opts.workerPath,
      dataDir: opts.dataDir,
      environment: opts.environment,
      role: opts.role,
      onEvent: opts.onEvent,
      backoffMs: opts.backoffMs ?? [1000, 2000, 4000],
      maxRestarts: opts.maxRestarts ?? 3,
      windowMs: opts.windowMs ?? 60_000,
      startClient: opts.startClient ?? ((w, d, e, o) => StorageClient.start(w, d, e, o)),
    };
    // `then` and friends stay undefined, so awaiting the proxy can't hang.
    this.api = new Proxy({} as AsyncApi<StoreApi>, {
      get: (_target, name) =>
        typeof name === 'string' && (methodsFor(opts.role) as readonly string[]).includes(name)
          ? (...args: unknown[]) => this.call(name as keyof StoreApi, args)
          : undefined,
    });
  }

  /** Whether a worker is running right now. */
  get isUp(): boolean {
    return this.client !== undefined;
  }

  /**
   * Starts the first worker and keeps it going: if the start fails (a lock, a slow disk, a timeout) it is
   * retried with backoff, exactly like a later death, and abandoned after repeated failures.
   */
  async begin(): Promise<void> {
    try {
      await this.start();
    } catch (err) {
      this.died(err instanceof Error ? err : new Error(String(err)), true);
    }
  }

  /** Starts one worker. Rejects if it can't start; a later death is handled by restarting. */
  async start(): Promise<void> {
    const { client, schemaVersion, migration } = await this.opts.startClient(this.opts.workerPath, this.opts.dataDir, this.opts.environment, {
      onDeath: (err) => this.died(err),
      role: this.opts.role,
    });
    if (this.stopped) {
      // stop() was called while this worker was starting: don't keep it.
      await client.close();
      return;
    }
    this.client = client;
    this.failedStarts = 0;
    this.opts.onEvent?.({ type: 'ready', schemaVersion, restarts: this.restartTimes.length, ...(migration ? { migration } : {}) });
  }

  /** Stops restarting and closes the worker cleanly. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    const client = this.client;
    this.client = undefined;
    await client?.close();
  }

  private call(method: keyof StoreApi, args: unknown[]): Promise<never> {
    const client = this.client;
    if (!client) return Promise.reject(new Error('storage is unavailable'));
    return (client.api[method] as (...a: unknown[]) => Promise<never>)(...args);
  }

  /**
   * A worker died, or one failed to start. Deaths are counted inside a time window; failed starts are counted
   * in a row, because a start that hangs until its own timeout (120 s) is slower than the window.
   */
  private died(err: Error, failedStart = false): void {
    this.client = undefined;
    if (this.stopped) return;
    this.opts.onEvent?.({ type: 'died', error: err.message });
    const now = Date.now();
    this.restartTimes = this.restartTimes.filter((t) => now - t < this.opts.windowMs);
    if (failedStart) this.failedStarts += 1;
    if (this.restartTimes.length >= this.opts.maxRestarts || this.failedStarts > this.opts.maxRestarts) {
      this.gaveUp = true;
      this.opts.onEvent?.({ type: 'gave-up', error: err.message });
      return;
    }
    const delay = this.opts.backoffMs[Math.min(this.restartTimes.length, this.opts.backoffMs.length - 1)] ?? 1000;
    this.restartTimes.push(now);
    this.opts.onEvent?.({ type: 'restarting', inMs: delay });
    this.restartTimer = setTimeout(() => void this.restart(), delay);
    this.restartTimer.unref?.();
  }

  private async restart(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.start();
    } catch (err) {
      // It failed again while starting: the same rules apply.
      this.died(err instanceof Error ? err : new Error(String(err)), true);
    }
  }

  /** True once repeated deaths made the supervisor stop trying. */
  get hasGivenUp(): boolean {
    return this.gaveUp;
  }
}
