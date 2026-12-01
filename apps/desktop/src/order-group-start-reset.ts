/**
 * The start-up reset of the order groups (Kenning's decision 62, the owner's amendment of KaDesk's decision 30 point 5; decision 43's 64a: every group is
 * reset at each start, so a press cut short by a quit never leaves one triggered).
 *
 * At start-up the core checks whether any order group may have tripped while improvedbroccoli was closed. When that check is clean and nothing is tripped, it sends
 * `order-groups-clean`, and main resets the groups it holds, so their state is known again. A trip found at start runs a press of the kill switch instead
 * (order-group-reports.ts), whose own resets cover every group. The reset is skipped while a press is under way, for the same reason: the press resets the groups
 * itself once its cancels are done, and a reset sent before then would undo its triggers. Only on the app's first core run: a core restarted mid-session may have
 * missed a trip the dead core never reported, and a reset then could undo it, so every later clean report is skipped.
 * Whether a press is under way is read again right before each reset is sent; an answer that can't be read counts as one under way.
 * A reset that isn't confirmed is tried again, 1 s then doubling to 30 s, until Kalshi confirms it (64a: it is what resets a group a quit left triggered in
 * the middle of a press), until a press begins (its resets cover the group), until main no longer holds the group, or until `stop()` (the quit). It never
 * presses and never triggers anything. Every line is a fixed phrase.
 */
import { RETRY_FIRST_MS, RETRY_MAX_MS, TRIGGER_CALL_TIMEOUT_MS, type ResetGroup } from './kill-switch';

export interface OrderGroupStartResetOptions {
  /** Whether a press of the kill switch is under way (its own resets cover the groups); a throw, or anything but `false`, counts as one under way. */
  pressing(): boolean;
  groups(): readonly string[];
  reset: ResetGroup;
  log(line: string): void;
  /** How long one group's reset may take (default: the kill switch's call timeout, 10 s). */
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export interface OrderGroupStartReset {
  /** The core's clean report: resets the groups on the app's first one only; every later one is skipped. */
  onClean(): void;
  /** At quit: no more retry, and a reset in flight is aborted. */
  stop(): void;
}

const PRESSING_LINE = 'order group: the start-up reset is skipped: a press of the kill switch is under way';

export function createOrderGroupStartReset(o: OrderGroupStartResetOptions): OrderGroupStartReset {
  const timeoutMs = o.timeoutMs ?? TRIGGER_CALL_TIMEOUT_MS;
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  let done = false;
  let stopped = false;
  let pressingLogged = false;
  /** The retries armed and the resets in flight, so `stop()` can end them. */
  const timers = new Set<unknown>();
  const controllers = new Set<AbortController>();

  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written changes nothing
    }
  };

  /** Fail-closed: an answer that can't be read counts as a press under way. */
  const isPressing = (): boolean => {
    try {
      return o.pressing() !== false;
    } catch {
      return true;
    }
  };

  /** One group's reset within the timeout: only 'confirmed' counts; a throw, a timeout or anything else is not. */
  const resetOne = (id: string): Promise<boolean> =>
    new Promise((resolve) => {
      const controller = new AbortController();
      controllers.add(controller);
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean): void => {
        if (finished) return;
        finished = true;
        controllers.delete(controller);
        if (timer !== undefined) clearTimeout(timer);
        resolve(ok);
      };
      try {
        timer = setTimeout(() => {
          finish(false);
          try {
            controller.abort();
          } catch {
            // the call is already counted as not confirmed
          }
        }, timeoutMs);
        controller.signal.addEventListener('abort', () => finish(false), { once: true });
        o.reset(id, controller.signal).then(
          (r) => finish(r === 'confirmed'),
          () => finish(false),
        );
      } catch {
        finish(false);
      }
    });

  const logPressing = (): void => {
    if (!pressingLogged) log(PRESSING_LINE);
    pressingLogged = true;
  };

  /** Whether main still holds the group; a throw counts as held (the reset is harmless). */
  const stillHeld = (id: string): boolean => {
    try {
      return o.groups().includes(id);
    } catch {
      return true;
    }
  };

  /** One try for one group; one that isn't confirmed is tried again after `wait`, the next wait doubling to 30 s. Never rejects. */
  const attempt = async (id: string, wait: number): Promise<void> => {
    if (stopped) return;
    // A press may have begun since: no reset is sent once one is under way (its own resets cover the group).
    if (isPressing()) {
      logPressing();
      return;
    }
    if (!stillHeld(id)) return;
    const ok = await resetOne(id);
    if (stopped) return;
    if (ok) {
      log('order group: reset at start-up (confirmed)');
      return;
    }
    log('order group: reset at start-up could not be confirmed; trying again');
    try {
      const t = setTimer(() => {
        timers.delete(t);
        void attempt(id, Math.min(wait * 2, RETRY_MAX_MS));
      }, wait);
      timers.add(t);
    } catch {
      log('order group: the start-up reset could not be tried again; it stays as it was');
    }
  };

  return {
    onClean(): void {
      if (done) {
        log("order group: the start-up reset is skipped: it runs only on the app's first core run");
        return;
      }
      done = true;
      if (isPressing()) {
        log(PRESSING_LINE);
        return;
      }
      let ids: readonly string[] = [];
      try {
        ids = [...o.groups()];
      } catch {
        ids = [];
      }
      if (ids.length === 0) {
        log('order group: the start-up reset has no group to reset');
        return;
      }
      for (const id of ids) void attempt(id, RETRY_FIRST_MS);
    },
    stop(): void {
      stopped = true;
      for (const t of [...timers]) {
        try {
          clearTimer(t);
        } catch {
          // stale by `stopped`
        }
      }
      timers.clear();
      for (const c of [...controllers]) {
        try {
          c.abort();
        } catch {
          // the call already counts as not confirmed
        }
      }
      controllers.clear();
    },
  };
}
