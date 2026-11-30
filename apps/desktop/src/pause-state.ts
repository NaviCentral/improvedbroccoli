/**
 * Main's holder of the exchange's pause status (KaDesk's D43 point 5) and the IPC handler behind `window.improvedbroccoli.pause`, with
 * Electron's parts passed in, so both are tested in Node (`main.ts` wires the real ones). The core says which of Kalshi's pauses the
 * exchange is in (`{ type: 'pause-status', status }`); main keeps the latest word, tells its listeners at every change (main sends it to the
 * main window on `PAUSE_BROADCAST_CHANNEL`), and answers it on `PAUSE_STATE_CHANNEL`. The page can only read it. The handler checks its
 * sender first; an untrusted sender, a holder that isn't built yet, or an unexpected throw answers the fixed "not accepted" value (`null`),
 * and a throw logs one fixed phrase, never the error's text. Arguments from the page are ignored.
 */
import type { PauseStatus } from '@improvedbroccoli/protocol';

export const PAUSE_STATE_CHANNEL = 'improvedbroccoli:pause:state';
/** Main sends the status to the main window on this channel at every change. */
export const PAUSE_BROADCAST_CHANNEL = 'improvedbroccoli:pause-state';

export interface PauseState {
  /** The latest status; `unknown` until a core says one, and after `reset`. */
  status(): PauseStatus;
  /** A core's message: anything that isn't one of the four words is taken as `unknown`. Listeners are told only on a change. */
  set(status: unknown): void;
  /** The core died or restarted: `unknown` until the next one says. */
  reset(): void;
  /** Every change; returns the way to stop listening. A listener that throws harms nothing. */
  onChange(listener: (status: PauseStatus) => void): () => void;
}

function safeLog(log: ((line: string) => void) | undefined, line: string): void {
  try {
    log?.(line);
  } catch {
    // a logger that throws must not change anything
  }
}

function asStatus(value: unknown): PauseStatus {
  return value === 'none' || value === 'trading' || value === 'exchange' ? value : 'unknown';
}

export function createPauseState(o: { log?: (line: string) => void } = {}): PauseState {
  let current: PauseStatus = 'unknown';
  const listeners = new Set<(status: PauseStatus) => void>();

  const change = (next: PauseStatus): void => {
    if (next === current) return;
    current = next;
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        safeLog(o.log, 'a pause status listener failed');
      }
    }
  };

  return {
    status: () => current,
    set: (status) => change(asStatus(status)),
    reset: () => change('unknown'),
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface PauseHandlerDeps<E> {
  /** `ipcMain.handle`. */
  handle: (channel: string, listener: (event: E, ...args: unknown[]) => unknown) => void;
  /** The sender check (see `isTrustedMainEvent` in `url-guard.ts`). */
  isTrusted: (event: E) => boolean;
  /** The pause state, or undefined until it is built. */
  pause: () => PauseState | undefined;
  /** One fixed line per unexpected failure (never the error's text). */
  log?: (line: string) => void;
}

/** Registers the one handler behind `window.improvedbroccoli.pause`. */
export function registerPauseHandlers<E>({ handle, isTrusted, pause, log }: PauseHandlerDeps<E>): void {
  handle(PAUSE_STATE_CHANNEL, (e): PauseStatus | null => {
    try {
      if (!isTrusted(e)) return null;
      const p = pause();
      if (!p) return null;
      return p.status();
    } catch {
      safeLog(log, `${PAUSE_STATE_CHANNEL} failed unexpectedly`);
      return null;
    }
  });
}
