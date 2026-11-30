/**
 * The core's side of the ledger's worker thread: starts it, sends it calls one at a time over the port and matches the answers,
 * and says when it is gone. Every error text here is a fixed phrase (the ledger service logs fixed lines; nothing is logged from here).
 *
 * A call the worker does not answer in time means the worker cannot be trusted: it is stopped, and every other call fails as
 * unavailable. Restarting is the ledger service's decision.
 *
 * The worker answers calls one at a time, in the order they were sent, so a call's time is counted from when the call before it was
 * answered (from when it was sent, when none was waiting): a call queued behind a long one is not cut short by the wait. The daily
 * backup (`backUpDaily`, step 6c), which copies the whole file, has 2 minutes; every other call has 10 seconds.
 */
import type { LedgerApi, LedgerMethod, LedgerRequest, LedgerWorkerLike } from './types';

const DEFAULT_START_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 10_000;
const DEFAULT_BACKUP_TIMEOUT_MS = 120_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;

const UNAVAILABLE = 'the ledger is unavailable';

interface Pending {
  resolve: (value: never) => void;
  reject: (error: Error) => void;
  /** How long the worker has to answer, counted from when this call reaches the front of the line (`armFront`). */
  limitMs: number;
  /** Set once the call is at the front of the line. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

function stop(worker: LedgerWorkerLike): void {
  try {
    const result = worker.terminate();
    if (result instanceof Promise) result.catch(() => undefined);
  } catch {
    /* already gone */
  }
}

export class LedgerClient {
  /** The ledger file's schema version, as the worker reported it when it was ready. */
  readonly schemaVersion: number;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly exitListeners: Array<() => void> = [];
  private dead = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  /** Ends a `close()` that is waiting for the worker's confirmation. */
  private wake: (() => void) | undefined;

  private constructor(
    private readonly worker: LedgerWorkerLike,
    schemaVersion: number,
    private readonly callTimeoutMs: number,
    private readonly backupTimeoutMs: number,
  ) {
    this.schemaVersion = schemaVersion;
    worker.on('message', (m) => this.onMessage(m));
    worker.on('error', () => this.gone());
    worker.on('exit', () => this.gone());
  }

  /** Spawns the worker and waits until it has opened the ledger file. Rejects with a fixed phrase when it cannot. */
  static start(
    spawn: () => LedgerWorkerLike,
    opts: { startTimeoutMs?: number; callTimeoutMs?: number; backupTimeoutMs?: number } = {},
  ): Promise<LedgerClient> {
    return new Promise((resolve, reject) => {
      let worker: LedgerWorkerLike;
      try {
        worker = spawn();
      } catch {
        reject(new Error('the ledger worker stopped'));
        return;
      }
      let settled = false;
      const settle = (run: () => void): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        run();
        return true;
      };
      const timer = setTimeout(() => {
        settle(() => {
          stop(worker);
          reject(new Error('the ledger did not start in time'));
        });
      }, opts.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);
      timer.unref?.();
      const stopped = () => settle(() => reject(new Error('the ledger worker stopped')));
      worker.on('message', (m: unknown) => {
        if (typeof m !== 'object' || m === null) return;
        const r = m as Record<string, unknown>;
        if (r.type === 'ready' && typeof r.schemaVersion === 'number') {
          settle(() =>
            resolve(
              new LedgerClient(
                worker,
                r.schemaVersion as number,
                opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
                opts.backupTimeoutMs ?? DEFAULT_BACKUP_TIMEOUT_MS,
              ),
            ),
          );
        } else if (r.type === 'failed' && typeof r.reason === 'string') {
          const reason = r.reason;
          settle(() => {
            stop(worker);
            reject(new Error(reason));
          });
        }
      });
      worker.on('error', stopped);
      worker.on('exit', stopped);
    });
  }

  /** False once the worker has exited, failed or been stopped, or the client was closed. */
  get alive(): boolean {
    return !this.dead;
  }

  /** Asks the ledger to do one of its methods. Calls are answered in the order they were sent. */
  call<M extends LedgerMethod>(method: M, ...args: Parameters<LedgerApi[M]>): Promise<ReturnType<LedgerApi[M]>> {
    if (this.dead) return Promise.reject(new Error(UNAVAILABLE));
    const id = this.nextId++;
    return new Promise<ReturnType<LedgerApi[M]>>((resolve, reject) => {
      const limitMs = method === 'backUpDaily' ? this.backupTimeoutMs : this.callTimeoutMs;
      this.pending.set(id, { resolve: resolve as (value: never) => void, reject, limitMs, timer: undefined });
      try {
        this.worker.postMessage({ type: 'call', id, method, args } satisfies LedgerRequest);
      } catch {
        // For example an argument that cannot be cloned: nothing was sent, and no deadline was started for it.
        this.pending.delete(id);
        reject(new Error('the ledger could not be asked'));
        return;
      }
      this.armFront();
    });
  }

  /**
   * Starts the deadline of the call at the front of the line (the oldest unanswered one), if it has none yet. The worker answers in
   * order, so the front is the call it is working on. A call not answered within its limit stops the worker, which fails the rest.
   */
  private armFront(): void {
    const first = this.pending.entries().next();
    if (first.done === true) return;
    const [id, p] = first.value;
    if (p.timer !== undefined) return;
    p.timer = setTimeout(() => {
      if (this.pending.get(id) !== p) return;
      this.pending.delete(id);
      p.reject(new Error('the ledger did not answer'));
      // The worker cannot be trusted now: stop it, which fails the rest as unavailable.
      stop(this.worker);
      this.gone();
    }, p.limitMs);
    p.timer.unref?.();
  }

  /**
   * Calls `listener` once when the worker exits, errors or is stopped (not for a `close()` this client asked for). A worker that is
   * already gone (and not by a requested close) calls it at once.
   */
  onExit(listener: () => void): void {
    if (this.dead && !this.closing) {
      try {
        listener();
      } catch {
        /* a listener's failure must not reach the caller */
      }
      return;
    }
    this.exitListeners.push(listener);
  }

  /**
   * Asks the ledger to close its file, waits for it to say so (or to exit, or for `timeoutMs`), then stops the worker.
   * Never rejects. Calling it again returns the same promise.
   */
  close(timeoutMs: number = DEFAULT_CLOSE_TIMEOUT_MS): Promise<void> {
    return (this.closePromise ??= this.doClose(timeoutMs));
  }

  private async doClose(timeoutMs: number): Promise<void> {
    this.closing = true;
    if (!this.dead) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.wake = undefined;
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        timer.unref?.();
        this.wake = done;
        try {
          this.worker.postMessage({ type: 'close' } satisfies LedgerRequest);
        } catch {
          done();
        }
      });
    }
    this.gone();
    stop(this.worker);
  }

  private onMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) return;
    const m = message as Record<string, unknown>;
    if (m.type === 'closed') {
      this.wake?.();
      return;
    }
    if (m.type !== 'result' || typeof m.id !== 'number') return;
    const p = this.pending.get(m.id);
    if (!p) return;
    if (m.ok === true) {
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      p.resolve(m.value as never);
    } else if (m.ok === false && typeof m.error === 'string') {
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      p.reject(new Error(m.error));
    } else {
      return;
    }
    this.armFront(); // the next call's time starts now
  }

  /** The worker is gone (or must be treated as gone): fail everything in flight, and report it once unless a close was asked for. */
  private gone(): void {
    const first = !this.dead;
    this.dead = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(UNAVAILABLE));
    }
    this.pending.clear();
    this.wake?.(); // a worker that exits while a close waits for its confirmation needs no more waiting
    if (first && !this.closing) {
      const listeners = this.exitListeners.splice(0);
      for (const l of listeners) {
        try {
          l();
        } catch {
          /* a listener's failure must not stop the others */
        }
      }
    }
  }
}
