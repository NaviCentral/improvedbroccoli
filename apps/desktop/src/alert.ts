/**
 * The page's alert call (docs/screen.md, rule 8: what interrupts plays a sound and flashes the taskbar), with Electron's parts passed
 * in, so it is tested in Node (`main.ts` wires the real ones). `alert('interrupt')` flashes the taskbar button, when the window is not in
 * front, until the window is focused, and plays Windows' default beep (at most one a second, so a burst of interrupts is one beep). Each
 * action runs on its own: one that throws does not skip the other. `alert('quiet')` and anything else do nothing here. The handler checks its sender first (the main window's top frame only);
 * a throw logs one fixed phrase, never the error's text. The page sends no data: only the kind.
 */

export const ALERT_CHANNEL = 'improvedbroccoli:alert';

/** The least time between two sounds. */
export const ALERT_SOUND_GAP_MS = 1000;

export interface AlerterDeps {
  /** Windows' default beep (`shell.beep`). */
  beep: () => void;
  /** Starts or stops the taskbar button's flashing (`BrowserWindow.flashFrame`). */
  flash: (on: boolean) => void;
  /** Whether the main window has the focus now. */
  isFocused: () => boolean;
  /** A monotonic clock in milliseconds (`performance.now`), for the one-a-second throttle. */
  now: () => number;
}

export interface Alerter {
  /** The page's call. Only 'interrupt' does anything. */
  alert(kind: unknown): void;
  /** The main window got the focus: the flashing stops. */
  onFocus(): void;
}

export function createAlerter({ beep, flash, isFocused, now }: AlerterDeps): Alerter {
  let lastSoundAt = Number.NEGATIVE_INFINITY;
  let flashing = false;
  return {
    alert(kind) {
      if (kind !== 'interrupt') return;
      let failed = false;
      try {
        if (!flashing && !isFocused()) {
          flashing = true;
          flash(true);
        }
      } catch {
        failed = true;
      }
      try {
        const t = now();
        if (t - lastSoundAt >= ALERT_SOUND_GAP_MS) {
          lastSoundAt = t;
          beep();
        }
      } catch {
        failed = true;
      }
      if (failed) throw new Error('alert action failed'); // the handler logs its one fixed line
    },
    onFocus() {
      if (!flashing) return;
      flashing = false;
      flash(false);
    },
  };
}

export interface AlertHandlerDeps<E> {
  /** `ipcMain.on` (the page sends and does not wait). */
  on: (channel: string, listener: (event: E, ...args: unknown[]) => void) => void;
  /** The sender check (see `isTrustedMainEvent` in `url-guard.ts`). */
  isTrusted: (event: E) => boolean;
  alerter: Alerter;
  /** One fixed line per unexpected failure (never the error's text). */
  log?: (line: string) => void;
}

/** Registers the one listener behind `window.improvedbroccoli.alert`. */
export function registerAlertHandler<E>({ on, isTrusted, alerter, log }: AlertHandlerDeps<E>): void {
  on(ALERT_CHANNEL, (e, kind) => {
    try {
      if (!isTrusted(e)) return;
      alerter.alert(kind);
    } catch {
      try {
        log?.(`${ALERT_CHANNEL} failed unexpectedly`);
      } catch {
        // a logger that throws must not change the answer
      }
    }
  });
}
