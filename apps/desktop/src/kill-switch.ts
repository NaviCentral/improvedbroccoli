import type { KillSwitchState, RearmOutcome } from '@improvedbroccoli/protocol';

/**
 * Main's kill switch (docs/stopping.md, "The kill switch and the latch" and "How the parts fit"), without Electron: the press, the trigger
 * loop for the live order groups, and the owner's re-arm. Money-path code, guarded.
 *
 * The press latches first (memory at once; the holder saves and retries the save itself), then, when order groups are live, sets the "trigger
 * pending" flag and triggers every group until Kalshi confirms each one. The press calls the holder without awaiting, so a trigger never waits
 * behind a file save, and it returns once the latch is saved or has failed. The re-arm is refused while a trigger is pending, needs the owner's
 * native confirmation, and a press during that confirmation wins. After the confirmation (a quit during it ends the re-arm, `not-asked`) it resets
 * every live order group on Kalshi (step 8a; Kalshi refuses new orders in a triggered group until it is reset) and only then clears the latch. A
 * press during the resets is looked at first, whatever the resets said: it triggers every group again. A reset that fails leaves the latch set.
 * Once the resets have begun, every end of the re-arm other than `rearmed` (a failed reset, a trigger that became pending, a latch no longer set,
 * a holder that fails to re-arm) triggers the groups again, so "latched" always means "every group triggered"; that blocks the next re-arm until
 * Kalshi confirms.
 *
 * "Only once nothing rests" (step 8b-ii; KaDesk's decisions 30 point 4, 32 point 3 and 33): after the confirmation and the checks that follow it, and before
 * any reset, the re-arm asks the core whether one of improvedbroccoli's orders rests on Kalshi (`checkNothingRests`, answered within 30 s). `rests` ends it
 * `orders-rest`; anything else but `none` (the check couldn't be made, a timeout, a throw, or no check given) ends it `rest-unchecked`, and a group
 * the resets would reset that the check wasn't given (one that appeared during it) does too. `stop()` during the check ends it `not-asked`. Each
 * leaves the latch set and touches no group. A press during the check wins, and the checks after the dialog are made again after it.
 *
 * A press from 'trip' is the core telling main that its order group tripped (KaDesk's decision 32 point 2). It latches and triggers every group as any
 * press does, and also sets the `tripped` flag that `state()` carries, so the band shows TRIPPED beside LATCHED. The flag is kept in memory only
 * (a new kill switch starts with it false, and `resumeAtStart()` does not set it, so after a restart the band shows LATCHED alone) and is cleared
 * only when a re-arm succeeds (`rearmed`): every other outcome of the re-arm, and a later press of any source, leaves it set.
 *
 * A 'trip' press may say `why` = 'while-closed' (Kenning's decision 62: the start-up check found fills, while improvedbroccoli was closed, that may have tripped a group).
 * It latches and triggers exactly as any trip does and also sets `trippedWhy`, which `state()` carries only while it is set. It is kept like `tripped`:
 * a later live trip does not clear it, and only a successful re-arm clears it, with `tripped`. Every other press source ignores `why`.
 */
export type KillSwitchSource = 'button' | 'tray' | 'hotkey' | 'trip';

/** What this module uses of main's latch holder (latch-holder.ts). */
export interface KillSwitchHolder {
  isLatched(): boolean;
  saving(): boolean;
  /** Sets memory before its first await. */
  latch(): Promise<boolean>;
  /** Rejects: 'a trigger is still pending', 'the latch was set again during the re-arm', 'the latch marker could not be removed', or a save error. */
  rearm(): Promise<void>;
  groups(): string[];
  triggerPending(): boolean;
  /** Sets memory before its first await; the holder retries the save itself until saved. Never rejects; true once saved. */
  setTriggerPending(on: boolean): Promise<boolean>;
  /** After any change of the latch, the groups, the flag or the saving state, a background reload that recovers them included. */
  onStatus(listener: () => void): () => void;
}

export interface KillSwitch {
  /**
   * The press (the top-bar button, the tray, the hotkey, or 'trip': the core reported that its order group tripped). Latches first, then triggers
   * every live group without waiting for any save. A 'trip' press also sets the in-memory `tripped` flag, which only a successful re-arm clears;
   * with `why` = 'while-closed' it sets `trippedWhy` as well (Kenning's decision 62), cleared the same way. Never rejects.
   */
  press(source: KillSwitchSource, why?: 'while-closed'): Promise<void>;
  /** The owner's re-arm. Never rejects. */
  rearm(): Promise<RearmOutcome>;
  state(): KillSwitchState;
  /** After any change; a throwing listener harms nothing. Returns the way to stop listening. */
  onState(listener: (state: KillSwitchState) => void): () => void;
  /** At start, after the holder's load: a pending trigger saved by an earlier run of this environment is retried. */
  resumeAtStart(): void;
  /** At quit: stops the trigger retries (timers cleared). */
  stop(): void;
}

export type TriggerGroup = (id: string, signal: AbortSignal) => Promise<'confirmed' | 'retry'>;
/** Resets one group on Kalshi at the re-arm (step 8a): 'confirmed' once Kalshi has it (a group Kalshi no longer has included), 'retry' otherwise. */
export type ResetGroup = (id: string, signal: AbortSignal) => Promise<'confirmed' | 'retry'>;
/**
 * The re-arm's check that none of improvedbroccoli's orders rests (step 8b-ii): given the groups main holds, 'none', 'rests' or 'unchecked'. The signal is
 * aborted when the check's 30 s timeout passes and at `stop()`.
 */
export type CheckNothingRests = (groups: string[], signal: AbortSignal) => Promise<'none' | 'rests' | 'unchecked'>;

export const TRIGGER_RETRY_FIRST_MS = 1000;
export const TRIGGER_RETRY_MAX_MS = 30000;
/** One trigger call that has not answered by now counts as a retry, so a call that never settles can't stall the loop. */
export const TRIGGER_CALL_TIMEOUT_MS = 10000;
/** The re-arm's check that nothing rests, unanswered by now, counts as not made (the core gives its own answer by 20 s). */
export const REST_CHECK_TIMEOUT_MS = 30000;

export function createKillSwitch(o: {
  holder: KillSwitchHolder;
  // Step 8 builds the real trigger: main signs `PUT /portfolio/order_groups/{id}/trigger` with the trading key. Until then it is undefined,
  // and since no order group can exist before step 8, nothing is triggered.
  /**
   * Triggers one group on Kalshi: 'confirmed' once Kalshi has it, 'retry' otherwise. Undefined until step 8 builds it. The signal is aborted when the
   * call's 10 s timeout passes and at `stop()`: a call that is still waiting on the network must give up then.
   * Step 8: `resumeAtStart()` runs before main builds the key service, so this function must look the key service up when it is called, and treat
   * "no trading key yet" as 'retry'. A call it cannot make yet must also honour the signal.
   */
  triggerGroup?: TriggerGroup;
  /**
   * Resets one group on Kalshi at the re-arm (step 8a): 'confirmed' once Kalshi has it (a group Kalshi no longer has included), 'retry' otherwise.
   * The signal is aborted when the call's 10 s timeout passes and at `stop()`. Undefined: a re-arm with any live group is refused ('reset-failed'),
   * since Kalshi refuses new orders in a triggered group until it is reset.
   */
  resetGroup?: ResetGroup;
  /**
   * The re-arm's check that none of improvedbroccoli's orders rests (step 8b-ii; main asks the core). Undefined: every re-arm that gets past the confirmation is
   * refused ('rest-unchecked'), since a re-arm can't rest on a check that wasn't made (KaDesk's decision 32 point 3).
   */
  checkNothingRests?: CheckNothingRests;
  /** Main's native confirmation: 'confirmed' only for the owner's explicit "Re-arm trading" answer; 'unavailable' when it couldn't be shown. */
  confirmRearm: () => Promise<'confirmed' | 'cancelled' | 'unavailable'>;
  log: (line: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}): KillSwitch {
  const { holder, triggerGroup, resetGroup, checkNothingRests, confirmRearm } = o;
  /** A logger that throws harms neither the press nor the loop. */
  const log = (l: string): void => {
    try {
      o.log(l);
    } catch {
      // a line that can't be written is lost; nothing else depends on it
    }
  };
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));

  let rearming = false;
  let stopped = false;
  /** An order group tripped (a 'trip' press): in memory only, cleared only by a successful re-arm. */
  let tripped = false;
  /** Why it tripped, when not seen live (a 'trip' press with `why`): set and cleared with `tripped`. */
  let trippedWhy: 'while-closed' | undefined;
  const listeners = new Set<(state: KillSwitchState) => void>();

  const state = (): KillSwitchState => ({
    latched: holder.isLatched(),
    saving: holder.saving(),
    triggerPending: holder.triggerPending(),
    rearming,
    tripped,
    ...(trippedWhy !== undefined ? { trippedWhy } : {}),
  });
  let last = state();

  /** Tells the listeners, only when the state differs from the last one told. A listener that throws harms nothing. */
  const emit = (): void => {
    const now = state();
    if (
      now.latched === last.latched &&
      now.saving === last.saving &&
      now.triggerPending === last.triggerPending &&
      now.rearming === last.rearming &&
      now.tripped === last.tripped &&
      now.trippedWhy === last.trippedWhy
    )
      return;
    last = now;
    for (const listener of [...listeners]) {
      try {
        listener(now);
      } catch {
        log('a kill switch listener failed');
      }
    }
  };
  holder.onStatus(emit);

  // ---- the trigger loop
  let loopRunning = false;
  /** Told apart so a stale timer or round can't revive a stopped loop. */
  let loopId = 0;
  let delay = TRIGGER_RETRY_FIRST_MS;
  let timer: unknown;
  let hasTimer = false;
  /** Groups Kalshi has confirmed in this loop's run. */
  const confirmed = new Set<string>();
  /** Bumped synchronously by every press, before any await: a press during the loop's last save or the re-arm's dialog must not be lost. */
  let pressCount = 0;
  /** True while the press runs its synchronous part: the holder's status calls then do not start a loop of their own. */
  let inPress = false;
  /** True while the flag is set by the late-group handler or a round, so the status call that setting it causes does not come back in. */
  let beginning = false;
  /** The timeouts of the trigger and reset calls in flight, so `stop()` can clear them, and their controllers, so it can abort them. */
  const callTimers = new Set<unknown>();
  const callControllers = new Set<AbortController>();
  /** Groups this loop has called at least once: a group not in it is a late one, which hurries a waiting loop. Cleared when the loop ends. */
  const tried = new Set<string>();
  /** True once `resumeAtStart()` has run: the groups the file held then were set aside (see there). */
  let startTaken = false;
  let loggedNoTrigger = false;

  /** Never rejects: a rejection of a holder call is logged as a fixed phrase. */
  const quiet = (p: Promise<unknown>, line: string): Promise<void> =>
    p.then(
      () => undefined,
      () => log(line),
    );

  const clearLoopTimer = (): void => {
    if (!hasTimer) return;
    hasTimer = false;
    try {
      clearTimer(timer);
    } catch {
      // a timer that can't be cleared is stale by its loop id
    }
  };

  const endLoop = (): void => {
    loopRunning = false;
    loopId++;
    delay = TRIGGER_RETRY_FIRST_MS;
    tried.clear();
    clearLoopTimer();
  };

  /** Sets the flag again; never throws. Memory is set before the save, so this is cheap to call. */
  const setFlag = (): void => {
    const was = beginning;
    beginning = true;
    try {
      void quiet(holder.setTriggerPending(true), 'the trigger flag could not be set');
    } catch {
      log('the trigger flag could not be set');
    } finally {
      beginning = was;
    }
  };

  /** A loop waiting out a backoff runs its round now, and its backoff starts again at 1 s. */
  const hurry = (): void => {
    clearLoopTimer();
    delay = TRIGGER_RETRY_FIRST_MS;
    void round(loopId);
  };

  const scheduleNext = (id: number): void => {
    const wait = delay;
    delay = Math.min(delay * 2, TRIGGER_RETRY_MAX_MS);
    hasTimer = true;
    timer = setTimer(() => {
      if (id !== loopId) return;
      hasTimer = false;
      void round(id);
    }, wait);
  };

  const abortCall = (c: AbortController): void => {
    try {
      c.abort();
    } catch {
      // an abort that fails changes nothing: the call is already counted as a retry
    }
  };

  /**
   * One call to Kalshi for one group (the trigger of the loop, or the reset of the re-arm), answered within TRIGGER_CALL_TIMEOUT_MS: a throw, a
   * timeout, an abort (the timeout's, or `stop()`'s) or anything but 'confirmed' counts as 'retry'.
   * Step 8: re-triggering a group that is already triggered must count as 'confirmed' (Kalshi's answer for that is not verified yet).
   */
  const callGroup = (fn: TriggerGroup | ResetGroup, g: string): Promise<'confirmed' | 'retry'> =>
    new Promise((resolve) => {
      let done = false;
      let t: unknown;
      let hasT = false;
      const controller = new AbortController();
      callControllers.add(controller);
      const finish = (r: 'confirmed' | 'retry'): void => {
        if (done) return;
        done = true;
        callControllers.delete(controller);
        if (hasT) {
          callTimers.delete(t);
          try {
            clearTimer(t);
          } catch {
            // a timeout that can't be cleared is harmless: the call is done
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
        // without a timeout the call is still made
      }
      // An abort settles the call as a retry, so a re-arm waiting on a reset does not hang when `stop()` aborts it.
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

  /**
   * The re-arm's check (step 8b-ii), answered within REST_CHECK_TIMEOUT_MS: a throw, a timeout, an abort (the timeout's, or `stop()`'s) or anything
   * but 'none' or 'rests' counts as 'unchecked'. Its timeout and controller sit with the group calls', so `stop()` clears and aborts them too.
   */
  const callCheck = (fn: CheckNothingRests, groups: string[]): Promise<'none' | 'rests' | 'unchecked'> =>
    new Promise((resolve) => {
      let done = false;
      let t: unknown;
      let hasT = false;
      const controller = new AbortController();
      callControllers.add(controller);
      const finish = (r: 'none' | 'rests' | 'unchecked'): void => {
        if (done) return;
        done = true;
        callControllers.delete(controller);
        if (hasT) {
          callTimers.delete(t);
          try {
            clearTimer(t);
          } catch {
            // a timeout that can't be cleared is harmless: the check is done
          }
        }
        resolve(r);
      };
      try {
        t = setTimer(() => {
          finish('unchecked');
          abortCall(controller);
        }, REST_CHECK_TIMEOUT_MS);
        hasT = true;
        callTimers.add(t);
      } catch {
        // without a timeout the check is still asked
      }
      controller.signal.addEventListener('abort', () => finish('unchecked'), { once: true });
      try {
        fn(groups, controller.signal).then(
          (r) => finish(r === 'none' || r === 'rests' ? r : 'unchecked'),
          () => finish('unchecked'),
        );
      } catch {
        finish('unchecked');
      }
    });

  /** One round: triggers every group not yet confirmed, and clears the flag once all are (no group at all clears it too). */
  const round = async (id: number): Promise<void> => {
    if (id !== loopId || stopped) return;
    try {
      const epoch = pressCount;
      const todo = holder.groups().filter((g) => !confirmed.has(g));
      if (todo.length > 0 && !triggerGroup) {
        // Groups appeared with nothing to trigger them: the trigger stays pending.
        endLoop();
        return;
      }
      // A failed clear leaves memory's flag false while the loop goes on: with a group to trigger, the flag goes back.
      if (todo.length > 0 && !holder.triggerPending()) setFlag();
      for (const g of todo) tried.add(g);
      const results = await Promise.all(todo.map((g) => callGroup(triggerGroup as TriggerGroup, g)));
      if (id !== loopId) return;
      let ok = 0;
      todo.forEach((g, i) => {
        if (results[i] === 'confirmed') {
          confirmed.add(g);
          ok++;
        }
      });
      if (todo.length > 0) log(`order group triggers: ${ok} confirmed, ${todo.length - ok} to retry`);
      if (holder.groups().every((g) => confirmed.has(g))) {
        const cleared = await holder.setTriggerPending(false);
        if (id !== loopId) return;
        if (cleared) {
          if (pressCount !== epoch) {
            // A press came while the flag was being cleared: it may have been saved before that clear. Set it again and trigger afresh.
            log('the kill switch was pressed during the clear; triggering again');
            confirmed.clear();
            void quiet(holder.setTriggerPending(true), 'the trigger flag could not be set');
            await round(id);
            return;
          }
          if (holder.groups().some((g) => !confirmed.has(g))) {
            // A group appeared while the flag was being cleared: the flag goes back and the new group is triggered.
            log('an order group appeared during the clear; triggering it');
            void quiet(holder.setTriggerPending(true), 'the trigger flag could not be set');
            await round(id);
            return;
          }
          log('every order group is triggered; the trigger is no longer pending');
          endLoop();
          emit();
          return;
        }
        log('the trigger flag could not be cleared; trying again');
      }
    } catch {
      log('a trigger round failed; trying again');
    }
    if (id === loopId && !stopped) scheduleNext(id);
  };

  const startLoop = (): void => {
    if (stopped) return;
    if (loopRunning) {
      // A second press does not start a second loop, but while the loop waits out a backoff it hurries the next round.
      if (hasTimer) hurry();
      return;
    }
    if (!triggerGroup && holder.groups().length > 0) {
      if (!loggedNoTrigger) {
        loggedNoTrigger = true;
        // Step 8 builds the trigger. Until then a pending trigger stays pending, and a re-arm is refused, which is the safe side.
        log('order groups cannot be triggered yet; the trigger stays pending');
      }
      return;
    }
    loopRunning = true;
    void round(loopId);
  };

  // A group that appears (or a flag the holder recovers by a background reload) while the latch is set is triggered too.
  holder.onStatus(() => {
    if (inPress || beginning || stopped || !triggerGroup || !holder.isLatched()) return;
    if (loopRunning) {
      // The loop runs: an unconfirmed group needs the flag (a failed clear left it false), and a group the loop has not called yet does not wait out the backoff.
      if (!holder.groups().some((g) => !confirmed.has(g))) return;
      if (!holder.triggerPending()) setFlag();
      if (hasTimer && holder.groups().some((g) => !confirmed.has(g) && !tried.has(g))) hurry();
      return;
    }
    // Before `resumeAtStart()` and with no press and no pending flag, this is a plain start, latched until its load says otherwise: it must not
    // trigger the healthy groups it loads. After it, the groups the file held are already counted as confirmed, so only a new one is triggered.
    if (pressCount === 0 && !holder.triggerPending() && !startTaken) return;
    if (!holder.groups().some((g) => !confirmed.has(g))) return;
    log('an order group is not triggered yet; triggering it');
    setFlag();
    startLoop();
  });

  // ---- the press
  const press = async (source: KillSwitchSource, why?: 'while-closed'): Promise<void> => {
    pressCount++;
    // Set before the latch, so a state told during the press already carries it. Only a trip carries a reason.
    if (source === 'trip') {
      tripped = true;
      if (why === 'while-closed') trippedWhy = 'while-closed';
    }
    inPress = true;
    let latchDone: Promise<void> = Promise.resolve();
    // The holder is called without awaiting: memory is set before each call's first await, so the trigger never waits behind a file save.
    try {
      latchDone = quiet(holder.latch(), 'the kill switch press failed');
    } catch {
      log('the kill switch press failed');
    }
    log(`kill switch pressed (${source})`);
    // Apart from the latch: a failure of it never skips the trigger.
    try {
      if (holder.groups().length > 0) {
        if (!loopRunning) confirmed.clear();
        void quiet(holder.setTriggerPending(true), 'the kill switch press failed');
        startLoop();
      }
    } catch {
      log('the kill switch press failed');
    } finally {
      inPress = false;
    }
    await latchDone;
    emit();
  };

  // ---- the re-arm
  const rearm = async (): Promise<RearmOutcome> => {
    const done = (outcome: RearmOutcome, line: string): RearmOutcome => {
      log(line);
      return outcome;
    };
    if (!holder.isLatched()) return done('not-latched', 're-arm: not latched');
    if (rearming) return done('busy', 're-arm: already under way');
    // A loop that runs counts as pending, whatever memory's flag says: a failed clear can leave it false while a group is still being triggered.
    if (holder.triggerPending() || loopRunning) return done('trigger-pending', 're-arm refused: a trigger is pending');
    rearming = true;
    emit();
    const pressesBefore = pressCount;
    try {
      let answer: unknown;
      try {
        answer = await confirmRearm();
      } catch {
        answer = 'unavailable';
      }
      if (answer === 'cancelled') return done('cancelled', 're-arm: cancelled');
      if (answer !== 'confirmed') return done('not-asked', 're-arm: the confirmation could not be shown');
      // A quit during the dialog: no reset and no save. Nothing may start calls after `stop()`.
      if (stopped) return done('not-asked', 're-arm: stopped');
      // The dialog took time: a press during it wins, then look again.
      if (pressCount !== pressesBefore) return done('latched-again', 're-arm: the kill switch was pressed during the confirmation');
      if (holder.triggerPending() || loopRunning) return done('trigger-pending', 're-arm refused: a trigger became pending');
      if (!holder.isLatched()) return done('not-latched', 're-arm: no longer latched');
      // Only once nothing rests (step 8b-ii; KaDesk's decisions 30 point 4, 32 point 3 and 33): after the confirmation, so the answer is fresh, and before the
      // resets, so no group is reset unless it passed. Nothing has been reset yet, so a refusal here leaves every group as the latch left it.
      if (!checkNothingRests) return done('rest-unchecked', "re-arm refused: the check that none of improvedbroccoli's orders rests is not available; still latched");
      let checkGroups: string[];
      try {
        checkGroups = [...holder.groups()];
      } catch {
        return done('rest-unchecked', 're-arm refused: the order groups could not be read for the check; still latched');
      }
      log("re-arm: checking that none of improvedbroccoli's orders rests");
      const rests = await callCheck(checkNothingRests, checkGroups);
      // The check took time: a quit or a press during it wins, then look again.
      if (stopped) return done('not-asked', 're-arm: stopped');
      if (pressCount !== pressesBefore) return done('latched-again', 're-arm: the kill switch was pressed during the check');
      if (rests === 'rests') return done('orders-rest', 're-arm refused: an order improvedbroccoli placed still rests on Kalshi; still latched');
      if (rests !== 'none') return done('rest-unchecked', "re-arm refused: the check that none of improvedbroccoli's orders rests could not be made; still latched");
      log("re-arm: none of improvedbroccoli's orders rests");
      if (holder.triggerPending() || loopRunning) return done('trigger-pending', 're-arm refused: a trigger became pending');
      if (!holder.isLatched()) return done('not-latched', 're-arm: no longer latched');
      // Kalshi refuses new orders in a triggered group until it is reset, so every live group is reset before the latch is cleared. A group that
      // cannot be reset leaves the latch set; there is no retry loop, the owner tries again.
      // Once the resets have begun, a group may be reset (so no longer triggered) while the latch stays set. Every end of the re-arm other than
      // `rearmed` therefore triggers the groups again, so "latched" always means "every group triggered". That sets the flag, which blocks the next
      // re-arm until Kalshi confirms the triggers. It relies on a second trigger of an already triggered group counting as confirmed, which step 8a's
      // check verified (KaDesk's decision 30 point 1). `replaceLoop` ends a loop still running first, so a round in flight can't count a trigger that came before a reset.
      const triggerAgain = (replaceLoop: boolean): void => {
        if (replaceLoop) endLoop();
        setFlag();
        startLoop();
      };
      let groups: string[];
      try {
        groups = [...holder.groups()];
      } catch {
        return done('reset-failed', 're-arm refused: the order groups could not be read');
      }
      // A group that appeared during the check wasn't in it: no group is reset that the check didn't cover. Nothing has been reset yet.
      if (groups.some((g) => !checkGroups.includes(g))) return done('rest-unchecked', 're-arm refused: an order group appeared during the check; still latched');
      if (groups.length > 0) {
        if (!resetGroup) return done('reset-failed', 're-arm refused: the order groups cannot be reset yet');
        log(`re-arm: resetting ${groups.length} order group(s)`);
        const results = await Promise.all(groups.map((g) => callGroup(resetGroup, g)));
        // The resets settled, whatever they said: a group just reset is no longer triggered, so none counts as confirmed (a later loop or press
        // must not skip it).
        for (const g of groups) confirmed.delete(g);
        // The resets took time: a press during them is looked at first, whatever the resets said, since its triggers may have reached Kalshi
        // before a reset. Trigger every group afresh; a loop still running (a round in flight, or a backoff) is replaced by a new one, so its
        // round can't count a trigger that came before a reset.
        if (pressCount !== pressesBefore) {
          endLoop();
          confirmed.clear();
          setFlag();
          startLoop();
          return done('latched-again', 're-arm: the kill switch was pressed during the reset');
        }
        const failed = results.filter((r) => r !== 'confirmed').length;
        if (failed > 0) {
          triggerAgain(true);
          return done('reset-failed', `re-arm refused: ${failed} of ${groups.length} order groups could not be reset; still latched`);
        }
        log(`re-arm: ${groups.length} order group(s) reset`);
        if (holder.triggerPending() || loopRunning) {
          triggerAgain(true);
          return done('trigger-pending', 're-arm refused: a trigger became pending');
        }
        if (!holder.isLatched()) {
          triggerAgain(true);
          return done('not-latched', 're-arm: no longer latched');
        }
      }
      try {
        await holder.rearm();
        // The groups were reset before this (step 8a): what was confirmed no longer holds, and a loop that began during the save (a late group while latched) has nothing left to do.
        confirmed.clear();
        endLoop();
        // Only a successful re-arm clears the trip; the `emit` in `finally` tells it.
        tripped = false;
        trippedWhy = undefined;
        return done('rearmed', 're-arm: done');
      } catch (err) {
        // The latch stays set, and the groups were reset: trigger them again (a loop that began during the save is kept: its triggers came after
        // the resets).
        if (groups.length > 0) triggerAgain(false);
        const message = err instanceof Error ? err.message : '';
        if (message === 'the latch was set again during the re-arm') return done('latched-again', 're-arm: the latch was set again');
        if (message === 'a trigger is still pending') return done('trigger-pending', 're-arm refused: a trigger is still pending');
        return done('not-saved', 're-arm: not saved');
      }
    } finally {
      rearming = false;
      emit();
    }
  };

  return {
    press,
    rearm,
    state,
    onState(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    resumeAtStart() {
      // It was read from this environment's file. With no group the loop's first round has nothing to trigger and clears the flag.
      // The groups the file held, with no trigger pending, were triggered and confirmed by an earlier run: they are counted as confirmed, so a restart
      // latched with every trigger confirmed does not trigger them again, while a group first reported later (one reconciliation adopts, step 8) is triggered.
      // Step 8 must still make an already-triggered group count as confirmed when it is triggered again.
      if (!holder.triggerPending()) for (const g of holder.groups()) confirmed.add(g);
      startTaken = true;
      if (holder.triggerPending()) startLoop();
    },
    stop() {
      stopped = true;
      endLoop();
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
