/**
 * The IPC handlers behind `window.improvedbroccoli.tradingLock` (docs/stopping.md, "The trading lock"; Kenning's decision 55), with Electron's parts passed
 * in, so they are tested in Node (`main.ts` wires the real ones). The page reads the state and, after its own confirmation, asks to lock
 * or unlock; main acts on the request (the tray works too). Each handler checks its sender first; an untrusted sender, a holder that isn't
 * built yet, or an unexpected throw answers the safe value (`null` for the state, `false` for lock and unlock: nothing changed), and a
 * throw logs one fixed phrase, never the error's text. Locking is the safe direction and is never refused; unlocking is refused while
 * the app is quitting, and an unlock the holder does not complete is reported to `onUnlockRefused`. Arguments from the page are ignored.
 */
import type { TradingLockState } from '@improvedbroccoli/protocol';
import type { TradingLockHolder } from './trading-lock-holder';

export const TRADING_LOCK_STATE_CHANNEL = 'improvedbroccoli:trading-lock:state';
export const TRADING_LOCK_LOCK_CHANNEL = 'improvedbroccoli:trading-lock:lock';
export const TRADING_LOCK_UNLOCK_CHANNEL = 'improvedbroccoli:trading-lock:unlock';
/** Main sends the state to the main window on this channel at every change. */
export const TRADING_LOCK_BROADCAST_CHANNEL = 'improvedbroccoli:trading-lock-state';

export interface TradingLockHandlerDeps<E> {
  /** `ipcMain.handle`. */
  handle: (channel: string, listener: (event: E, ...args: unknown[]) => unknown) => void;
  /** The sender check (see `isTrustedMainEvent` in `url-guard.ts`). */
  isTrusted: (event: E) => boolean;
  /** The lock's holder, or undefined until it is built. */
  holder: () => TradingLockHolder | undefined;
  /** One fixed line per unexpected failure (never the error's text). */
  log?: (line: string) => void;
  /** True once a quit has begun: an unlock is refused then. */
  quitting: () => boolean;
  /** Called when the holder's unlock does not complete (main's audit's `unlockRefused`). A throw here changes nothing. */
  onUnlockRefused?: () => void;
}

/** Registers the handlers behind `window.improvedbroccoli.tradingLock`: the state, lock and unlock. */
export function registerTradingLockHandlers<E>({ handle, isTrusted, holder, log, quitting, onUnlockRefused }: TradingLockHandlerDeps<E>): void {
  const logFixed = (channel: string): void => {
    try {
      log?.(`${channel} failed unexpectedly`);
    } catch {
      // a logger that throws must not change the answer
    }
  };

  handle(TRADING_LOCK_STATE_CHANNEL, (e): TradingLockState | null => {
    try {
      if (!isTrusted(e)) return null;
      const h = holder();
      if (!h) return null;
      return h.state();
    } catch {
      logFixed(TRADING_LOCK_STATE_CHANNEL);
      return null;
    }
  });

  handle(TRADING_LOCK_LOCK_CHANNEL, (e): boolean => {
    try {
      if (!isTrusted(e)) return false;
      const h = holder();
      if (!h) return false;
      h.lock();
      return true;
    } catch {
      logFixed(TRADING_LOCK_LOCK_CHANNEL);
      return false;
    }
  });

  handle(TRADING_LOCK_UNLOCK_CHANNEL, async (e): Promise<boolean> => {
    try {
      if (!isTrusted(e)) return false;
      const h = holder();
      if (!h) return false;
      if (quitting()) return false;
      if (await h.unlock()) return true;
      refused(onUnlockRefused);
      return false;
    } catch {
      logFixed(TRADING_LOCK_UNLOCK_CHANNEL);
      return false;
    }
  });
}

/** Tells the audit that an unlock did not happen; a throw here must not change the answer. */
function refused(onUnlockRefused: (() => void) | undefined): void {
  try {
    onUnlockRefused?.();
  } catch {
    // nothing to do
  }
}
