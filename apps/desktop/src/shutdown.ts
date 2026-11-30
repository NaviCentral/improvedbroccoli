/**
 * Ending the app cleanly (docs/desktop.md, "Shutting down"). One coordinator decides when the process may exit:
 * when the core has confirmed its clean shutdown, or when the grace period runs out, whichever comes first.
 *
 * - A user quit gets the full grace period (7 s). The core is asked to stop its work and close the storage worker,
 *   so the WAL is checkpointed.
 * - A Windows session end (log off, restart, shutdown) gets a short one (1.5 s), because Windows ends apps that
 *   outlast it. If it arrives while a user quit is still waiting, it shortens the wait, never extends it.
 * - However many requests arrive, the core is asked once and `exit` is called exactly once.
 */
export type ShutdownReason = 'user' | 'session-end';
export type ShutdownState = 'running' | 'shutting-down' | 'done';

export interface ShutdownOptions {
  /**
   * Asks the core to shut down, saying why (the reason of the request that began the shutdown). Resolves when it has confirmed, or when
   * it is gone. May reject: that ends the wait too.
   */
  askCore: (reason: ShutdownReason) => Promise<void>;
  /**
   * Tells the core, with a second message, that a session end has arrived during a user quit (so it stops waiting for the kill switch's
   * sweep). Called at most once, and only then. A throw is ignored.
   */
  tellCoreSessionEnd?: () => void;
  /** Ends the process. Called exactly once. */
  exit: () => void;
  /** Grace for a user quit. Default 7000 ms (the core's sweep may wait 2 s before its 4 s flush; KaDesk's decision 45 point 6). */
  graceMs?: number;
  /** Grace for a session end. Default 1500 ms. */
  sessionGraceMs?: number;
  /** Injectable for tests. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class ShutdownCoordinator {
  private current: ShutdownState = 'running';
  private done: Promise<void> | undefined;
  private finishNow: (() => void) | undefined;
  private timer: unknown;
  private deadline = 0;
  private firstReason: ShutdownReason | undefined;
  private sessionEndSent = false;
  private readonly o: Required<Omit<ShutdownOptions, 'askCore' | 'exit' | 'tellCoreSessionEnd'>> &
    Pick<ShutdownOptions, 'askCore' | 'exit' | 'tellCoreSessionEnd'>;

  constructor(opts: ShutdownOptions) {
    this.o = {
      askCore: opts.askCore,
      exit: opts.exit,
      tellCoreSessionEnd: opts.tellCoreSessionEnd,
      graceMs: opts.graceMs ?? 7000,
      sessionGraceMs: opts.sessionGraceMs ?? 1500,
      now: opts.now ?? Date.now,
      setTimer: opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
    };
  }

  get state(): ShutdownState {
    return this.current;
  }

  /** Whether shutdown has begun (the app must not start new work, or restart the core). */
  get started(): boolean {
    return this.current !== 'running';
  }

  /** Begins the shutdown, or (if it has begun) speeds it up for a session end. The same promise every time. */
  request(reason: ShutdownReason): Promise<void> {
    const grace = reason === 'session-end' ? this.o.sessionGraceMs : this.o.graceMs;
    if (this.done) {
      // Already under way. A session end shortens what is left of the wait; nothing ever lengthens it.
      if (this.current === 'shutting-down' && reason === 'session-end') {
        const shorter = this.o.now() + grace;
        if (shorter < this.deadline) this.arm(shorter);
        if (this.firstReason === 'user' && !this.sessionEndSent) {
          // The core was asked for a user quit, so it may be waiting for the sweep: tell it, once, that the wait is over.
          this.sessionEndSent = true;
          try {
            this.o.tellCoreSessionEnd?.();
          } catch {
            // The wait here is shortened regardless; a failed message changes nothing.
          }
        }
      }
      return this.done;
    }
    this.firstReason = reason;
    this.current = 'shutting-down';
    this.done = new Promise<void>((resolve) => {
      let finished = false;
      this.finishNow = () => {
        if (finished) return;
        finished = true;
        this.o.clearTimer(this.timer);
        this.current = 'done';
        try {
          this.o.exit();
        } catch {
          // Nothing more can be done from here, and a throw would only become an unhandled rejection in main.
        } finally {
          resolve();
        }
      };
    });
    this.arm(this.o.now() + grace);
    let asked: Promise<void>;
    try {
      asked = this.o.askCore(reason);
    } catch {
      asked = Promise.resolve(); // asking failed at once: nothing to wait for
    }
    void asked.then(
      () => this.finishNow?.(),
      () => this.finishNow?.(),
    );
    return this.done;
  }

  private arm(deadline: number): void {
    this.o.clearTimer(this.timer);
    this.deadline = deadline;
    this.timer = this.o.setTimer(() => this.finishNow?.(), Math.max(0, deadline - this.o.now()));
  }
}
