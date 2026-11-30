/**
 * Keeps the core (a utility process) alive (docs/desktop.md, "Core supervision"): it pings it, kills it if it stops answering, and
 * restarts it, with a growing delay, whenever it exits for any reason other than a shutdown. After repeated crashes in
 * a short time it gives up and says so.
 *
 * There is ONE path to a restart: the child's exit. A hung core is killed, and its exit then restarts it, so two cores
 * never run at once and a killed core is not restarted twice.
 */
import type { CoreToMain, MainToCore } from '@improvedbroccoli/protocol';
import type { RestartPolicy } from './restart-policy';

/** The part of Electron's UtilityProcess the supervisor uses. */
export interface ChildLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  kill(): boolean;
  on(event: 'message', listener: (message: CoreToMain) => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
}

export interface CoreSupervisorOptions {
  /** Starts a new core process. */
  fork: () => ChildLike;
  policy: RestartPolicy;
  /** Every message from the core except `pong`. */
  onMessage: (message: CoreToMain, child: ChildLike) => void;
  /** The core exited and will be restarted after `delayMs` (or not at all, if it gave up). */
  onExit?: (code: number | null, next: { action: 'restart'; delayMs: number } | { action: 'give-up' } | { action: 'none' }) => void;
  onGaveUp: () => void;
  log?: (line: string) => void;
  pingIntervalMs?: number;
  /** Missed pings after which a core that has said `ready` is killed. Default 3. */
  maxMissedPings?: number;
  /** Missed pings tolerated BEFORE its first `ready` (a cold, scanned first start is slow). Default 15, about 30 s. */
  maxMissedPingsBeforeReady?: number;
  /** Injectable for tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  setRepeating?: (fn: () => void, ms: number) => unknown;
  clearRepeating?: (handle: unknown) => void;
}

export class CoreSupervisor {
  private child: ChildLike | undefined;
  private stopped = false;
  private gaveUp = false;
  private restartTimer: unknown;
  private pingTimer: unknown;
  private missed = 0;
  /** Whether the running core has said `ready` yet. */
  private ready = false;
  private pingId = 0;
  /** How many times the core has been (re)started after the first start. */
  restarts = 0;
  private readonly o: Required<Omit<CoreSupervisorOptions, 'onExit' | 'log'>> & Pick<CoreSupervisorOptions, 'onExit' | 'log'>;

  constructor(opts: CoreSupervisorOptions) {
    this.o = {
      ...opts,
      pingIntervalMs: opts.pingIntervalMs ?? 2000,
      maxMissedPings: opts.maxMissedPings ?? 3,
      maxMissedPingsBeforeReady: opts.maxMissedPingsBeforeReady ?? 15,
      setTimer: opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
      setRepeating: opts.setRepeating ?? ((fn, ms) => setInterval(fn, ms)),
      clearRepeating: opts.clearRepeating ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>)),
    };
  }

  /** The running core, if there is one. */
  get current(): ChildLike | undefined {
    return this.child;
  }

  get hasGivenUp(): boolean {
    return this.gaveUp;
  }

  /** Starts the core and the ping timer. */
  start(): void {
    if (this.stopped || this.child) return;
    this.launch();
    if (this.gaveUp) return;
    this.o.clearRepeating(this.pingTimer);
    this.pingTimer = this.o.setRepeating(() => this.ping(), this.o.pingIntervalMs);
    (this.pingTimer as { unref?: () => void } | undefined)?.unref?.();
  }

  send(message: MainToCore, transfer?: unknown[]): void {
    this.child?.postMessage(message, transfer);
  }

  /** No more restarts, and no more pings. The running core is left alone: it is being shut down, not killed. */
  stop(): void {
    this.stopped = true;
    this.o.clearTimer(this.restartTimer);
    this.o.clearRepeating(this.pingTimer);
  }

  /** Kills the running core (used at the very end of a shutdown). */
  kill(): void {
    this.child?.kill();
  }

  /** Starts a core. If it can't even be started (the file is missing, or locked by a scanner), that counts as a crash. */
  private launch(): void {
    let child: ChildLike;
    try {
      child = this.o.fork();
    } catch (err) {
      this.o.log?.(`could not start the core: ${err instanceof Error ? err.name : 'error'}`);
      this.child = undefined;
      this.died(null);
      return;
    }
    this.child = child;
    this.missed = 0;
    this.ready = false;
    child.on('message', (message) => {
      if (this.child !== child) return; // a late message from a core that has been replaced
      if (message.type === 'pong') {
        this.missed = 0;
        return;
      }
      if (message.type === 'ready') this.ready = true;
      this.guard('onMessage', () => this.o.onMessage(message, child));
    });
    child.on('exit', (code) => this.exited(child, code));
  }

  private ping(): void {
    if (!this.child || this.stopped) return;
    this.missed += 1;
    const limit = this.ready ? this.o.maxMissedPings : this.o.maxMissedPingsBeforeReady;
    if (this.missed > limit) {
      this.o.log?.(`core unresponsive${this.ready ? '' : ' (it never said ready)'}; killing it (its exit restarts it)`);
      this.missed = 0;
      this.child.kill(); // the exit handler restarts it
      return;
    }
    this.child.postMessage({ type: 'ping', id: ++this.pingId } satisfies MainToCore);
  }

  private exited(child: ChildLike, code: number | null): void {
    if (this.child !== child) return;
    this.child = undefined;
    this.log(`core exited (code ${code})`);
    this.died(code);
  }

  private log(line: string): void {
    this.o.log?.(line);
  }

  /**
   * Runs one of the owner's callbacks so that a throw cannot stop the supervisor: a restart still gets its timer, a
   * give-up still happens, and the next message is still handled. Only the callback's name is logged, never the error.
   */
  private guard(name: 'onMessage' | 'onExit' | 'onGaveUp', fn: () => void): void {
    try {
      fn();
    } catch {
      this.o.log?.(`the core's ${name} handler failed`);
    }
  }

  /** The core is gone (it exited, or could not be started): restart it after a delay, or give up. */
  private died(code: number | null): void {
    if (this.stopped) {
      this.guard('onExit', () => this.o.onExit?.(code, { action: 'none' }));
      return;
    }
    const decision = this.o.policy.next();
    this.guard('onExit', () => this.o.onExit?.(code, decision));
    if (decision.action === 'give-up') {
      this.gaveUp = true;
      this.o.clearRepeating(this.pingTimer);
      this.o.log?.('core crashed repeatedly; giving up');
      this.guard('onGaveUp', () => this.o.onGaveUp());
      return;
    }
    this.o.log?.(`restarting core in ${decision.delayMs} ms`);
    this.restartTimer = this.o.setTimer(() => {
      if (this.stopped || this.child) return;
      this.restarts += 1;
      this.launch();
    }, decision.delayMs);
  }
}
