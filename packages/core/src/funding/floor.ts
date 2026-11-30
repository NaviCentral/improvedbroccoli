/**
 * The floor loop (design 4.3): keeps shards 2 and 3 at their floor by asking the mover to top each up, once the core is ready, after
 * fills and ended moves, on a kick (the order path's second pass, or the core's latch, lock, production-setting or group-trip change) and on a
 * 60 s heartbeat. It makes no move itself and decides no amount: the mover
 * measures the shortfall (fresh), applies the $1 minimum, joins nothing and sends nothing while a move to the shard is unresolved.
 *
 * A check runs the shards one after the other (2, then 3), never two checks at once (one asked meanwhile runs once more after), and
 * never while moves are stopped (the latch, the lock, production orders off, the start-up check not settled, a tripped group, no money key, a blocked journal,
 * shutdown): `stopped()` is asked before each top-up and a throw counts as stopped ('latched'). While stopped the check is tried
 * again every second, so the floor resumes within a second of the stop clearing. Nothing here throws or rejects.
 *
 * **After a move Kalshi failed** (`onMoveFailed`; decision 28, the owner's 18a) no top-up is asked for `FAILED_HOLD_MS` (60 s, the
 * heartbeat's period): checks in that time ask the mover nothing and leave the state as the last check left it (a stop the floor sees
 * still shows), and one check runs when the hold ends. Another failed move starts the hold again. So a Kalshi that fails every move
 * gets one try a minute from the floor, not one try after another. Known limits: a stop only the mover reports (`journal-blocked`) shows
 * when the hold ends, though the mover refuses moves all the same; a top-up the mover was already handling when the failure landed goes
 * on; and the hold is in memory, so a restart starts without it.
 *
 * Logs record state changes only, as fixed phrases (never an amount, a shard with an amount, an ID or a key).
 */
import { isFundedShard } from './limits';
import type { FundingLimits } from './limits';
import type { Mover, StopReason } from './mover';

export interface FloorDeps {
  mover: Pick<Mover, 'topUp'>;
  limits: FundingLimits;
  /** True once the core has the money key, the account, Kalshi's status and the owner's production setting (design 4.3 point 1). */
  ready(): boolean;
  stopped(): StopReason | undefined;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
  log(line: string): void;
}

export type FloorState = 'waiting' | 'stopped' | 'kept' | 'under';

export interface Floor {
  /** The first check once ready (polled every 1 s until ready), then a 60 s heartbeat. */
  start(): void;
  /** A check, debounced to one a second. */
  onFill(): void;
  /** A check. */
  onMoveEnded(): void;
  /** A move Kalshi failed (decision 28): no top-up for `FAILED_HOLD_MS`, then a check (the owner's 18a). */
  onMoveFailed(): void;
  /** A check now (the order path's second pass found a shard short, or a stop changed: the core's latch, lock, production setting or a trip). */
  kick(): void;
  stop(): void;
  /**
   * For the funding line, as of the last check: `waiting` before the core is ready and until the first check ends, `stopped` when moves
   * are stopped, `kept` when every shard is at its floor (or within the mover's minimum of it), `under` when one is short (a top-up
   * sent, refused or failed).
   */
  state(): FloorState;
}

export const READY_POLL_MS = 1_000;
export const HEARTBEAT_MS = 60_000;
export const FILL_DEBOUNCE_MS = 1_000;
export const STOPPED_RETRY_MS = 1_000;
/** How long the floor asks for no top-up after a move Kalshi failed (the owner's 18a): the heartbeat's period. */
export const FAILED_HOLD_MS = HEARTBEAT_MS;

export const LOG_KEPT = 'funding: the floor is kept';
export const LOG_UNDER = 'funding: a shard is under the floor';
export const logStopped = (reason: StopReason): string => `funding: moves are stopped (${reason})`;

const STOP_REASONS: ReadonlySet<string> = new Set(['shutdown', 'latched', 'locked', 'production-off', 'start-up-check', 'group-tripped', 'no-money-key', 'journal-blocked']);

export function createFloor(deps: FloorDeps): Floor {
  let started = false;
  let ready = false;
  let ended = false;
  let running = false;
  let again = false;
  let state: FloorState = 'waiting';
  let stateKey = 'waiting';
  let readyTimer: unknown;
  let heartbeatTimer: unknown;
  let fillTimer: unknown;
  let retryTimer: unknown;
  /** Set while the hold after a failed move lasts (the owner's 18a). */
  let holdTimer: unknown;

  const clear = (t: unknown): void => {
    if (t === undefined) return;
    try {
      deps.clearTimer(t);
    } catch {
      /* nothing to clear */
    }
  };
  const arm = (fn: () => void, ms: number): unknown => {
    try {
      return deps.setTimer(fn, ms);
    } catch {
      return undefined;
    }
  };
  const log = (line: string): void => {
    try {
      deps.log(line);
    } catch {
      /* logging never stops the floor */
    }
  };

  const setState = (next: FloorState, reason?: StopReason): void => {
    const key = next === 'stopped' ? `stopped:${reason}` : next;
    state = next;
    if (key === stateKey) return;
    stateKey = key;
    if (next === 'kept') log(LOG_KEPT);
    else if (next === 'under') log(LOG_UNDER);
    else if (next === 'stopped' && reason !== undefined) log(logStopped(reason));
  };

  /** The reason moves are stopped, or undefined; a throw counts as stopped. */
  const stopReason = (): StopReason | undefined => {
    try {
      return deps.stopped();
    } catch {
      return 'latched';
    }
  };

  /** The shards with a floor above 0, in order (2 then 3). */
  const shards = (): number[] =>
    Object.keys(deps.limits.floorMicro)
      .map(Number)
      .filter((s) => isFundedShard(s) && s !== 0 && deps.limits.floorMicro[s]! > 0)
      .sort((a, b) => a - b);

  const heartbeat = (): void => {
    clear(heartbeatTimer);
    if (ended) return;
    heartbeatTimer = arm(() => {
      heartbeatTimer = undefined;
      request();
      if (!ended) heartbeat();
    }, HEARTBEAT_MS);
  };

  /** Moves are stopped: the check is tried again in a second, so the floor resumes soon after the stop clears. */
  const armRetry = (): void => {
    clear(retryTimer);
    retryTimer = arm(() => {
      retryTimer = undefined;
      request();
    }, STOPPED_RETRY_MS);
  };

  const checkOnce = async (): Promise<void> => {
    let under = false;
    let held = false;
    for (const shard of shards()) {
      if (ended) return;
      const reason = stopReason();
      if (reason !== undefined) {
        setState('stopped', reason);
        armRetry();
        return;
      }
      // The hold after a failed move: the mover is asked nothing until the hold ends, and the state stays as the last check left it.
      if (holdTimer !== undefined) {
        held = true;
        continue;
      }
      try {
        const r = await deps.mover.topUp(shard);
        if (ended) return;
        if (r.kind === 'refused') {
          if (STOP_REASONS.has(r.reason)) {
            setState('stopped', r.reason as StopReason);
            armRetry(); // the same retry as for the floor's own stop
            return;
          }
          under = true;
        } else if (r.kind === 'sent') {
          under = true;
        }
      } catch {
        if (ended) return;
        under = true;
      }
    }
    if (!ended && !held) setState(under ? 'under' : 'kept');
  };

  const request = (): void => {
    if (ended || !started || !ready) return;
    clear(retryTimer);
    retryTimer = undefined;
    if (running) {
      again = true;
      return;
    }
    running = true;
    void (async () => {
      try {
        do {
          again = false;
          await checkOnce();
        } while (again && !ended);
      } catch {
        /* checkOnce never throws; this keeps the loop alive if it ever does */
      } finally {
        running = false;
      }
    })();
  };

  const becomeReady = (): void => {
    ready = true;
    request();
    heartbeat();
  };

  const pollReady = (): void => {
    readyTimer = arm(() => {
      readyTimer = undefined;
      if (ended) return;
      let ok = false;
      try {
        ok = deps.ready() === true;
      } catch {
        ok = false;
      }
      if (ok) becomeReady();
      else pollReady();
    }, READY_POLL_MS);
  };

  return {
    start(): void {
      if (started || ended) return;
      started = true;
      let ok = false;
      try {
        ok = deps.ready() === true;
      } catch {
        ok = false;
      }
      if (ok) becomeReady();
      else pollReady();
    },
    onFill(): void {
      if (ended || fillTimer !== undefined) return;
      fillTimer = arm(() => {
        fillTimer = undefined;
        request();
      }, FILL_DEBOUNCE_MS);
    },
    onMoveEnded(): void {
      request();
    },
    onMoveFailed(): void {
      if (ended) return;
      clear(holdTimer);
      holdTimer = arm(() => {
        holdTimer = undefined;
        request();
      }, FAILED_HOLD_MS);
    },
    kick(): void {
      request();
    },
    stop(): void {
      ended = true;
      again = false;
      for (const t of [readyTimer, heartbeatTimer, fillTimer, retryTimer, holdTimer]) clear(t);
      readyTimer = heartbeatTimer = fillTimer = retryTimer = holdTimer = undefined;
    },
    state: () => state,
  };
}
