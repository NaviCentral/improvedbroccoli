/**
 * The start-up reset of the order groups (Kenning's decision 62, the owner's amendment of KaDesk's decision 30 point 5, which reset only at the kill switch's re-arm).
 *
 * At start-up the core checks whether any order group may have tripped while improvedbroccoli was closed. When that check is clean and nothing is tripped, it sends
 * `order-groups-clean`, and main resets the groups it holds (unless main is latched), so their state is known again. Only on the app's first core run: a core restarted
 * mid-session may have missed a trip the dead core never reported, and a reset then could undo it, so every later clean report is skipped.
 * The latch is read again right before each group's reset is sent.
 * A reset that is not confirmed leaves the group as it was; it never latches and never triggers anything. Every line is a fixed phrase.
 */
import { TRIGGER_CALL_TIMEOUT_MS, type ResetGroup } from './kill-switch';

export interface OrderGroupStartResetOptions {
  latched(): boolean;
  groups(): readonly string[];
  reset: ResetGroup;
  log(line: string): void;
  /** How long one group's reset may take (default: the kill switch's call timeout, 10 s). */
  timeoutMs?: number;
}

export interface OrderGroupStartReset {
  /** The core's clean report: resets the groups on the app's first one only; every later one is skipped. */
  onClean(): void;
}

const LATCHED_LINE = 'order group: the start-up reset is skipped: improvedbroccoli is latched';

export function createOrderGroupStartReset(o: OrderGroupStartResetOptions): OrderGroupStartReset {
  const timeoutMs = o.timeoutMs ?? TRIGGER_CALL_TIMEOUT_MS;
  let done = false;

  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written changes nothing
    }
  };

  /** Fail-closed: a latch that can't be read counts as latched. */
  const isLatched = (): boolean => {
    try {
      return o.latched() !== false;
    } catch {
      return true;
    }
  };

  /** One group's reset within the timeout: only 'confirmed' counts; a throw, a timeout or anything else is not. */
  const resetOne = (id: string): Promise<boolean> =>
    new Promise((resolve) => {
      const controller = new AbortController();
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean): void => {
        if (finished) return;
        finished = true;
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

  return {
    onClean(): void {
      if (done) {
        log("order group: the start-up reset is skipped: it runs only on the app's first core run");
        return;
      }
      done = true;
      if (isLatched()) {
        log(LATCHED_LINE);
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
      let latchedLogged = false;
      for (const id of ids) {
        // The latch may have changed since the check above: a group's reset is sent only while improvedbroccoli is still unlatched.
        if (isLatched()) {
          if (!latchedLogged) log(LATCHED_LINE);
          latchedLogged = true;
          continue;
        }
        void resetOne(id).then((ok) =>
          log(ok ? 'order group: reset at start-up (confirmed)' : 'order group: reset at start-up could not be confirmed; it stays as it was'),
        );
      }
    },
  };
}
