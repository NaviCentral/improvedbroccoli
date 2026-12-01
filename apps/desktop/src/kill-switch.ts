import type { KillSwitchState } from '@improvedbroccoli/protocol';

/**
 * Main's kill switch (decisions 41 and 43; docs/stopping.md, "The kill switch"), without Electron. Money-path code, guarded.
 *
 * It never latches. A press cancels the app's resting orders, triggers its order groups and resets them, and trading goes on; it is held in
 * memory only, so nothing of it outlives a quit (the next start resets every group: order-group-start-reset.ts and a trip found at start).
 *
 * **A press** (the button, the tray, the hotkey, or `trip`: the core reported an order group that tripped on its own, 63a) takes a new id
 * and, before anything else, tells its listeners (the caps' lift ends, the audit gets its row), tells the core `kill` with the id (the core
 * refuses every new order from then until `kill-over`, and sweeps), and starts the trigger loop. Then:
 * 1. **The triggers.** Every group main holds is triggered until Kalshi confirms it, in rounds: each round calls the groups held now that
 *    aren't confirmed yet, so a group the core makes during the press is triggered too, and one main no longer holds is dropped. A round
 *    that leaves one unconfirmed is followed by another after 1 s, doubling to 30 s. Each call is cut off after 10 s (`TRIGGER_CALL_TIMEOUT_MS`),
 *    and a throw, a timeout or anything but `confirmed` counts as a retry. A group already triggered (a trip) confirms again (step 8a's check).
 * 2. **The cancels.** The core's sweep, answered with `kill-swept` and the press's id (`onSwept`). An answer for another id changes nothing.
 * 3. **The resets**, once every trigger is confirmed and the core's answer is in: every group main holds is reset until Kalshi confirms it,
 *    in rounds as the triggers are (a group Kalshi no longer has counts as confirmed).
 * 4. **The end:** `stopping` turns false, `done` records the time and how many groups were reset, and the core is told `kill-over` with the id.
 *
 * A press during a press starts over at its first step, with a new id: the earlier press's rounds are dropped (their answers are ignored), its
 * calls still in flight are aborted, and its `kill-over` is never sent. A request already on its way to Kalshi may still land after the new press's
 * own: a late reset leaves a group untriggered during the new press, which the core's refusal and the new sweep cover and the new resets end anyway;
 * a late trigger after the new resets would reach the core's group keeper as a trip, which runs a press of its own. Nothing waits on the owner. A press with no core
 * running waits at the cancels: main sends `kill` again right after `init` to a core that starts while a press is under way
 * (`pressUnderWay`). `stop()` (the quit) ends every round and call; nothing is saved.
 *
 * `waitingFor` says what the press under way waits on: `triggers` while one isn't confirmed, then `cancels` until the core's answer, then
 * `resets`. `cause` is the press under way's, or the run's last one's: `owner` for the button, the tray and the hotkey, `trip` for a trip
 * seen live, `while-closed` for one the start-up check found (Kenning's decision 62).
 *
 * Every line is a fixed phrase with counts only, never a group ID. Nothing here throws: a listener, the logger or the core's send that
 * throws harms nothing.
 */
export type KillSwitchSource = 'button' | 'tray' | 'hotkey' | 'trip';
export type PressCause = NonNullable<KillSwitchState['cause']>;

/** One call to Kalshi for one group: 'confirmed' once Kalshi has it (for a reset, a group Kalshi no longer has included), 'retry' otherwise. */
export type TriggerGroup = (id: string, signal: AbortSignal) => Promise<'confirmed' | 'retry'>;
export type ResetGroup = (id: string, signal: AbortSignal) => Promise<'confirmed' | 'retry'>;

export interface KillSwitch {
  /** A press. A `trip` press with `why` = 'while-closed' is the start-up check's finding; every other source ignores `why`. Never throws. */
  press(source: KillSwitchSource, why?: 'while-closed'): void;
  /** The core's `kill-swept`: its sweep for the press with this id found none of improvedbroccoli's orders resting. Never throws. */
  onSwept(id: unknown): void;
  /** The id of the press under way, for main to send `kill` to a core right after its `init`; undefined when none is. */
  pressUnderWay(): number | undefined;
  /** The state (without `hotkey`, which main adds). */
  state(): KillSwitchState;
  /** After any change of the state; a throwing listener harms nothing. Returns the way to stop listening. */
  onState(listener: (state: KillSwitchState) => void): () => void;
  /** At each press, before the core is told: the caps' lift ends, the audit gets its row. A throwing listener harms nothing. */
  onPress(listener: (cause: PressCause) => void): () => void;
  /** At quit: ends every round, timer and call. Nothing is sent after it. */
  stop(): void;
}

export const RETRY_FIRST_MS = 1000;
export const RETRY_MAX_MS = 30000;
/** One trigger or reset call that has not answered by now counts as a retry, so a call that never settles can't stall the press. */
export const TRIGGER_CALL_TIMEOUT_MS = 10000;

export interface KillSwitchOptions {
  /** The order groups main holds now (order-groups-holder.ts), looked up at each round. A throw counts as a round that isn't done. */
  groups: () => readonly string[];
  /** Triggers one group on Kalshi (step 8a: `PUT /portfolio/order_groups/{id}/trigger`, signed with the trading key). The signal is aborted at the call's cut-off and at `stop()`. */
  triggerGroup: TriggerGroup;
  /** Resets one group on Kalshi. The signal is aborted at the call's cut-off and at `stop()`. */
  resetGroup: ResetGroup;
  /** Sends a message to the core running now (dropped when none is). */
  tellCore: (msg: { type: 'kill'; id: number } | { type: 'kill-over'; id: number }) => void;
  log: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

interface Press {
  id: number;
  cause: PressCause;
  /** Groups Kalshi has confirmed triggered in this press. */
  triggered: Set<string>;
  triggersDone: boolean;
  swept: boolean;
  resetting: boolean;
  /** Groups Kalshi has confirmed reset in this press. */
  reset: Set<string>;
  delay: number;
  timer: unknown;
  hasTimer: boolean;
  /** This press's calls in flight, aborted when a new press starts over. */
  calls: Set<AbortController>;
}

export function createKillSwitch(o: KillSwitchOptions): KillSwitch {
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written is lost; nothing else depends on it
    }
  };
  const now = o.now ?? Date.now;
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));

  let stopped = false;
  let lastId = 0;
  /** The press under way; undefined when none is. */
  let current: Press | undefined;
  let lastCause: PressCause | undefined;
  let lastDone: { atMs: number; groupsReset: number } | undefined;
  const listeners = new Set<(state: KillSwitchState) => void>();
  const pressListeners = new Set<(cause: PressCause) => void>();
  /** The cut-offs and controllers of the calls in flight, so `stop()` can clear and abort them. */
  const callTimers = new Set<unknown>();
  const callControllers = new Set<AbortController>();

  const state = (): KillSwitchState => {
    const p = current;
    return {
      stopping: p !== undefined,
      ...(p !== undefined ? { waitingFor: !p.triggersDone ? ('triggers' as const) : !p.swept ? ('cancels' as const) : ('resets' as const) } : {}),
      ...(lastCause !== undefined ? { cause: lastCause } : {}),
      ...(lastDone !== undefined ? { done: { ...lastDone } } : {}),
    };
  };
  let lastTold = JSON.stringify(state());

  /** Tells the listeners, only when the state differs from the last one told. */
  const emit = (): void => {
    const s = state();
    const key = JSON.stringify(s);
    if (key === lastTold) return;
    lastTold = key;
    for (const listener of [...listeners]) {
      try {
        listener(s);
      } catch {
        log('a kill switch listener failed');
      }
    }
  };

  const tell = (msg: { type: 'kill'; id: number } | { type: 'kill-over'; id: number }): void => {
    try {
      o.tellCore(msg);
    } catch {
      log('kill switch: the core could not be told');
    }
  };

  /** The groups held now, or undefined when they can't be read (the round is then not done). */
  const heldNow = (): string[] | undefined => {
    try {
      return [...o.groups()];
    } catch {
      return undefined;
    }
  };

  const clearPressTimer = (p: Press): void => {
    if (!p.hasTimer) return;
    p.hasTimer = false;
    try {
      clearTimer(p.timer);
    } catch {
      // a stale timer finds its press ended
    }
  };

  /** The next round of this press's loop, after its backoff (1 s, doubling to 30 s). */
  const scheduleNext = (p: Press, round: (id: number) => Promise<void>): void => {
    if (stopped || current !== p) return;
    const wait = p.delay;
    p.delay = Math.min(p.delay * 2, RETRY_MAX_MS);
    try {
      p.hasTimer = true;
      p.timer = setTimer(() => {
        p.hasTimer = false;
        void round(p.id);
      }, wait);
    } catch {
      p.hasTimer = false;
      log('kill switch: the next round could not be armed');
    }
  };

  const abortCall = (c: AbortController): void => {
    try {
      c.abort();
    } catch {
      // the call already counts as a retry
    }
  };

  /** One call for one group, answered within TRIGGER_CALL_TIMEOUT_MS: a throw, a timeout, an abort or anything but 'confirmed' is 'retry'. */
  const callGroup = (p: Press, fn: TriggerGroup | ResetGroup, g: string): Promise<'confirmed' | 'retry'> =>
    new Promise((resolve) => {
      let done = false;
      let t: unknown;
      let hasT = false;
      const controller = new AbortController();
      callControllers.add(controller);
      p.calls.add(controller);
      const finish = (r: 'confirmed' | 'retry'): void => {
        if (done) return;
        done = true;
        callControllers.delete(controller);
        p.calls.delete(controller);
        if (hasT) {
          callTimers.delete(t);
          try {
            clearTimer(t);
          } catch {
            // the call is done either way
          }
        }
        resolve(r);
      };
      try {
        t = setTimer(() => {
          finish('retry');
          abortCall(controller);
        }, TRIGGER_CALL_TIMEOUT_MS);
        hasT = true;
        callTimers.add(t);
      } catch {
        // without a cut-off the call is still made
      }
      controller.signal.addEventListener('abort', () => finish('retry'), { once: true });
      try {
        fn(g, controller.signal).then(
          (r) => finish(r === 'confirmed' ? 'confirmed' : 'retry'),
          () => finish('retry'),
        );
      } catch {
        finish('retry');
      }
    });

  const pressOf = (id: number): Press | undefined => (!stopped && current !== undefined && current.id === id ? current : undefined);

  // ---- the end
  const finish = (p: Press): void => {
    clearPressTimer(p);
    current = undefined;
    lastDone = { atMs: now(), groupsReset: p.reset.size };
    log(`kill switch: done; ${p.reset.size} order group(s) reset; trading goes on`);
    tell({ type: 'kill-over', id: p.id });
    emit();
  };

  // ---- the resets
  const resetRound = async (id: number): Promise<void> => {
    const p = pressOf(id);
    if (p === undefined) return;
    try {
      const held = heldNow();
      const todo = held === undefined ? [] : held.filter((g) => !p.reset.has(g));
      if (todo.length > 0) {
        const results = await Promise.all(todo.map((g) => callGroup(p, o.resetGroup, g)));
        if (pressOf(id) !== p) return;
        let ok = 0;
        todo.forEach((g, i) => {
          if (results[i] === 'confirmed') {
            p.reset.add(g);
            ok++;
          }
        });
        log(`kill switch: order group resets: ${ok} confirmed, ${todo.length - ok} to retry`);
      }
      const after = heldNow();
      if (after !== undefined && after.every((g) => p.reset.has(g))) {
        finish(p);
        return;
      }
    } catch {
      log('kill switch: a reset round failed; trying again');
    }
    scheduleNext(p, resetRound);
  };

  /** The resets begin once every trigger is confirmed and the core's sweep has answered. */
  const maybeReset = (p: Press): void => {
    if (!p.triggersDone || !p.swept || p.resetting || pressOf(p.id) !== p) return;
    p.resetting = true;
    clearPressTimer(p);
    p.delay = RETRY_FIRST_MS;
    emit();
    void resetRound(p.id);
  };

  // ---- the triggers
  const triggerRound = async (id: number): Promise<void> => {
    const p = pressOf(id);
    if (p === undefined) return;
    try {
      const held = heldNow();
      const todo = held === undefined ? [] : held.filter((g) => !p.triggered.has(g));
      if (todo.length > 0) {
        const results = await Promise.all(todo.map((g) => callGroup(p, o.triggerGroup, g)));
        if (pressOf(id) !== p) return;
        let ok = 0;
        todo.forEach((g, i) => {
          if (results[i] === 'confirmed') {
            p.triggered.add(g);
            ok++;
          }
        });
        log(`kill switch: order group triggers: ${ok} confirmed, ${todo.length - ok} to retry`);
      }
      const after = heldNow();
      if (after !== undefined && after.every((g) => p.triggered.has(g))) {
        p.triggersDone = true;
        log('kill switch: every order group is triggered');
        emit();
        maybeReset(p);
        return;
      }
    } catch {
      log('kill switch: a trigger round failed; trying again');
    }
    scheduleNext(p, triggerRound);
  };

  // ---- the press
  const press = (source: KillSwitchSource, why?: 'while-closed'): void => {
    if (stopped) return;
    const cause: PressCause = source === 'trip' ? (why === 'while-closed' ? 'while-closed' : 'trip') : 'owner';
    if (current !== undefined) {
      // A press during a press starts over: the earlier one's rounds are dropped, and its calls in flight aborted.
      const earlier = current;
      clearPressTimer(earlier);
      for (const c of [...earlier.calls]) abortCall(c);
      earlier.calls.clear();
    }
    const p: Press = {
      id: ++lastId,
      cause,
      triggered: new Set(),
      triggersDone: false,
      swept: false,
      resetting: false,
      reset: new Set(),
      delay: RETRY_FIRST_MS,
      timer: undefined,
      hasTimer: false,
      calls: new Set(),
    };
    current = p;
    lastCause = cause;
    log(`kill switch pressed (${source === 'trip' ? (cause === 'while-closed' ? 'a trip found at start' : 'an order group tripped') : source})`);
    for (const listener of [...pressListeners]) {
      try {
        listener(cause);
      } catch {
        log('a kill switch listener failed');
      }
    }
    tell({ type: 'kill', id: p.id });
    emit();
    void triggerRound(p.id);
  };

  return {
    press,
    onSwept(id) {
      const p = typeof id === 'number' ? pressOf(id) : undefined;
      if (p === undefined || p.swept) return;
      p.swept = true;
      log("kill switch: the core found none of improvedbroccoli's orders resting");
      emit();
      maybeReset(p);
    },
    pressUnderWay: () => (stopped ? undefined : current?.id),
    state,
    onState(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onPress(listener) {
      pressListeners.add(listener);
      return () => void pressListeners.delete(listener);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (current !== undefined) clearPressTimer(current);
      for (const t of [...callTimers]) {
        try {
          clearTimer(t);
        } catch {
          // stale by `stopped`
        }
      }
      callTimers.clear();
      for (const c of [...callControllers]) abortCall(c);
      callControllers.clear();
    },
  };
}
