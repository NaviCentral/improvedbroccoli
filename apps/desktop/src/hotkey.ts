/**
 * The kill switch's global hotkey (docs/stopping.md, "The kill switch", "What sets it off"), with Electron's `globalShortcut` passed in so it is
 * tested in Node (`main.ts` wires the real one). Money-path code, guarded.
 *
 * It registers at once. Electron's `register` returns false, and silently, when another program holds the key; a throw counts the same, and so does an
 * `isRegistered` that says false after a true answer. While it is unavailable it tries again every 60 s, because the other program may let the key go. The
 * owner may remap the key later (the settings panel), but can never turn it off: the only way to unregister is `dispose()`, at quit. A press only asks main
 * to press (`onPress`); a throw from it is logged as a fixed phrase and never escapes into Electron. Holding the key down is one press: a press counts only
 * after a second with no key event (`PRESS_JOIN_MS`).
 */

/** Electron's accelerator for the key. */
export const KILL_SWITCH_ACCELERATOR = 'Control+Alt+Shift+J';
/** The key as shown to the owner. */
export const KILL_SWITCH_HOTKEY_LABEL = 'Ctrl+Alt+Shift+J';
/** How long it waits before trying again while another program holds the key. */
export const HOTKEY_RETRY_MS = 60_000;
/**
 * A key event less than this many ms after the last key event (dropped or not) is a held key's repeat and is dropped, so holding the key down is one press
 * however long it is held. A second covers Windows' delay before a held key starts repeating (up to a second, the keyboard's setting).
 */
export const PRESS_JOIN_MS = 1000;

export type HotkeyStatus = 'registered' | 'unavailable';

export interface KillSwitchHotkey {
  status(): HotkeyStatus;
  /** Called at every change of the status (not at the first one, which is known when this module returns). Returns the way to stop listening. */
  onStatus(listener: (s: HotkeyStatus) => void): () => void;
  /** At quit: stops the retries and unregisters the key if it is registered. Idempotent; never throws. */
  dispose(): void;
}

export function registerKillSwitchHotkey(o: {
  /** `globalShortcut.register`: true when registered; false when another program holds the key. */
  register: (accelerator: string, callback: () => void) => boolean;
  /** `globalShortcut.unregister`. */
  unregister: (accelerator: string) => void;
  /** `globalShortcut.isRegistered`: whether this app holds the key. */
  isRegistered: (accelerator: string) => boolean;
  /** Main: `killSwitch.press('hotkey')`. */
  onPress: () => void;
  log: (line: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  /** The clock for joining a held key's repeats, in ms; default `Date.now`. */
  now?: () => number;
}): KillSwitchHotkey {
  /** A logger that throws harms nothing. */
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written is lost; nothing else depends on it
    }
  };
  const setTimer = o.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));

  let status: HotkeyStatus = 'unavailable';
  /** True while this module holds the key at Electron, so `dispose()` unregisters it. */
  let held = false;
  let disposed = false;
  let timer: unknown;
  let hasTimer = false;
  const listeners = new Set<(s: HotkeyStatus) => void>();

  const clock = o.now ?? Date.now;
  /** When the last key event happened, dropped or not (undefined before the first, or when the clock failed). */
  let lastKeyAt: number | undefined;

  /**
   * Chromium's Windows global shortcut fires again and again while the key is held (seen on the owner's machine, 2026-11-17), and every press during a
   * backoff runs an immediate trigger round, a burst of calls to Kalshi. So the first press always goes through, and a key event less than `PRESS_JOIN_MS`
   * after the last key event, dropped or not, is dropped: a held key is one press until it has been let go for a second. A second press within that second would
   * only start the press under way over again (decision 43), with its trigger calls sent again. A clock that throws or steps back never drops a press: a kill
   * switch press lost is worse than one too many.
   */
  const onKey = (): void => {
    let t: number | undefined;
    try {
      t = clock();
    } catch {
      t = undefined;
    }
    const since = t !== undefined && lastKeyAt !== undefined ? t - lastKeyAt : undefined;
    lastKeyAt = t;
    if (since !== undefined && since >= 0 && since < PRESS_JOIN_MS) return;
    try {
      o.onPress();
    } catch {
      log('the kill switch hotkey press failed');
    }
  };

  /** One try at the key. Never throws. */
  const attempt = (): HotkeyStatus => {
    try {
      // Held from an earlier try whose second check failed: Chromium likely refuses a second register of a key it holds (unsure), so ask before registering again.
      if (held && o.isRegistered(KILL_SWITCH_ACCELERATOR)) return 'registered';
      if (!o.register(KILL_SWITCH_ACCELERATOR, onKey)) return 'unavailable';
      held = true; // a true answer: unregister at quit, whatever the second check says
      return o.isRegistered(KILL_SWITCH_ACCELERATOR) ? 'registered' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };

  const schedule = (): void => {
    if (disposed) return;
    try {
      timer = setTimer(retry, HOTKEY_RETRY_MS);
      hasTimer = true;
    } catch {
      // without a timer there is no retry; the tray and the button still work
    }
  };

  const retry = (): void => {
    hasTimer = false;
    if (disposed || status === 'registered') return;
    apply(attempt());
    if (status === 'unavailable') schedule();
  };

  /** Takes the result of a try: logs the first result, and tells the listeners about each change. */
  let first = true;
  const apply = (next: HotkeyStatus): void => {
    const changed = next !== status;
    status = next;
    if (first || changed) {
      log(
        next === 'registered'
          ? `kill switch hotkey registered (${KILL_SWITCH_HOTKEY_LABEL})`
          : `kill switch hotkey unavailable: another program holds ${KILL_SWITCH_HOTKEY_LABEL}; the tray and the button still work`,
      );
    }
    first = false;
    if (!changed) return;
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        log('a kill switch hotkey listener failed');
      }
    }
  };

  apply(attempt());
  if (status === 'unavailable') schedule();

  return {
    status: () => status,
    onStatus(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (hasTimer) {
        hasTimer = false;
        try {
          clearTimer(timer);
        } catch {
          // stale by `disposed`
        }
      }
      if (held) {
        held = false;
        try {
          o.unregister(KILL_SWITCH_ACCELERATOR);
        } catch {
          // quitting anyway
        }
      }
      listeners.clear();
    },
  };
}
