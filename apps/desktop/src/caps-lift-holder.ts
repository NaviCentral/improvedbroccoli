import { CAPS_LIFT_MS, type CapsLiftState } from '@improvedbroccoli/protocol';

/**
 * Main's one lift of the caps, in memory only (KaDesk's decision 59 points 5 to 7; docs/stopping.md): what the core, the page and the tray are told comes from here.
 * It is never saved, so every run starts with the caps on, and a lift ends
 *  - by itself, 24 hours after it began (`CAPS_LIFT_MS`; a timer that waits at most a minute at a time and is set again until `liftedUntil`, and every read of the
 *    state looks at the clock too, and main reads it when the machine wakes, so a sleeping machine or a timer that fired early or late changes nothing),
 *  - at each press of the kill switch (`onPress()`, which main calls at every press: the button, the tray, the hotkey or a trip; decision 43, 66a),
 *  - at the owner's restore, a click on the CAPS LIFTED chip in the status line (`restore('owner')`), and
 *  - when improvedbroccoli quits (main restores ('quit') as the shutdown begins, so the core is told before it is shut down; nothing is saved; the core's own check of the
 *    time and main's exit end it too).
 * A lift is refused while a press of the kill switch is under way (decision 43, 66a) or once the holder is stopped (at exit; from the quit's start, main's own `quitBegun()`
 * check refuses one). Restoring is the safe direction: it applies at once in memory and never waits on a listener.
 *
 * Each change tells the core (`tellCore(until)`), the page (`tellWindow(state)`) and the tray (`tellTray(state)`), the core first, each guarded so one that
 * throws harms neither the others nor the state. A core restart asks `resend()`, which tells the core the state as it is now. Log lines are fixed phrases.
 * Nothing here throws.
 */
export interface CapsLiftHolder {
  /** The state now: { liftedUntil }. A lift whose time has passed is restored first ('expired'). */
  state(): CapsLiftState;
  /**
   * Lifts the caps for 24 hours from now. Answers `lifted` (also when it was lifted already: the end is not extended), or `refused` while a press of the kill
   * switch is under way (or whether one is can't be read), once `stop()` was called, or when the clock can't be read. Never throws.
   */
  lift(): 'lifted' | 'refused';
  /** Restores the caps at once; a fixed `reason` goes in the log line. Nothing happens when they hold already. Never throws. */
  restore(reason: string): void;
  /** A press of the kill switch (the button, the tray, the hotkey or a trip): restores the caps ('kill switch'). Never throws. */
  onPress(): void;
  /** A core has just become ready: tells it the state as it is now (null once `stop()` was called; the core counts the caps as held until told). Never throws. */
  resend(): void;
  /** At quit: no more timer, and no lift after it. */
  stop(): void;
}

export interface CapsLiftHolderDeps {
  /** Tells the core (`{ type: 'caps-lift', until }`): the Unix ms the lift ends at, or null. */
  tellCore: (until: number | null) => void;
  /** Tells the main window's page. */
  tellWindow: (state: CapsLiftState) => void;
  /** Tells the tray (its menu and tooltip). */
  tellTray: (state: CapsLiftState) => void;
  /** Whether a press of the kill switch is under way; a throw, or anything but `false`, reads as one under way. */
  isPressing: () => boolean;
  log: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** No timer waits longer than this: a timer may not count the time a PC sleeps, so the lift's end is looked at again every minute. */
const MAX_WAIT_MS = 60_000;

const two = (n: number): string => String(n).padStart(2, '0');

/** HH:MM in local time, as the page's band shows it. */
function clockText(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function createCapsLiftHolder(o: CapsLiftHolderDeps): CapsLiftHolder {
  const now = o.now ?? ((): number => Date.now());
  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));
  /** A logger that throws must not change anything. */
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // nothing to do
    }
  };

  let liftedUntil: number | null = null;
  let stopped = false;
  let timer: unknown;
  let hasTimer = false;
  /** Bumped at every lift and restore: a timer whose number is no longer the latest is stale. */
  let epoch = 0;

  const cancelTimer = (): void => {
    if (!hasTimer) return;
    hasTimer = false;
    try {
      clearTimer(timer);
    } catch {
      // a timer that can't be cleared is stale by its epoch
    }
  };

  /** Tells the core, the page and the tray, in that order; each guarded. */
  const tellAll = (): void => {
    const until = liftedUntil;
    try {
      o.tellCore(until);
    } catch {
      log('[main] caps: the core could not be told');
    }
    try {
      o.tellWindow({ liftedUntil: until });
    } catch {
      log('[main] caps: the page could not be told');
    }
    try {
      o.tellTray({ liftedUntil: until });
    } catch {
      log('[main] caps: the tray could not be told');
    }
  };

  const restoreNow = (reason: string): void => {
    if (liftedUntil === null) return;
    liftedUntil = null;
    epoch++;
    cancelTimer();
    log(`[main] caps: restored (${reason})`);
    tellAll();
  };

  /** Looks at the clock: a lift whose time has come is restored. */
  const expireIfDue = (): void => {
    try {
      if (liftedUntil !== null && !(now() < liftedUntil)) restoreNow('expired');
    } catch {
      restoreNow('clock'); // a clock that can't be read: the safe direction
    }
  };

  const arm = (until: number, mine: number): void => {
    let wait: number;
    try {
      wait = Math.min(Math.max(0, until - now()), MAX_WAIT_MS);
    } catch {
      wait = 0;
    }
    hasTimer = true;
    timer = setTimer(() => {
      if (mine !== epoch) return;
      hasTimer = false;
      expireIfDue();
      // A timer that fired before the end (every wait is at most `MAX_WAIT_MS`) is set again for what is left.
      if (mine === epoch && liftedUntil !== null) arm(liftedUntil, mine);
    }, wait);
  };

  return {
    state() {
      expireIfDue();
      return { liftedUntil };
    },

    lift() {
      try {
        if (stopped) return 'refused';
        expireIfDue();
        if (liftedUntil !== null) return 'lifted';
        let pressing = true;
        try {
          pressing = o.isPressing() !== false;
        } catch {
          // read as a press under way
        }
        if (pressing) {
          log('[main] caps: lift refused (a press under way)');
          return 'refused';
        }
        const until = now() + CAPS_LIFT_MS;
        if (!Number.isFinite(until)) return 'refused';
        liftedUntil = until;
        const mine = ++epoch;
        cancelTimer();
        try {
          arm(until, mine);
        } catch {
          // no timer: every read of the state and the core's own clock still end it
          hasTimer = false;
        }
        log(`[main] caps: lifted until ${clockText(until)}`);
        tellAll();
        return 'lifted';
      } catch {
        return 'refused';
      }
    },

    restore(reason) {
      try {
        restoreNow(reason);
      } catch {
        // restoring happened in memory first
      }
    },

    onPress() {
      try {
        restoreNow('kill switch');
      } catch {
        // restoring happened in memory first
      }
    },

    resend() {
      try {
        expireIfDue();
        try {
          o.tellCore(stopped ? null : liftedUntil); // once stopped (a quit), the caps count as held
        } catch {
          log('[main] caps: the core could not be told');
        }
      } catch {
        // nothing to do
      }
    },

    stop() {
      stopped = true;
      cancelTimer();
      epoch++;
    },
  };
}
