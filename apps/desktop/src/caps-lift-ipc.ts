/**
 * The IPC handlers behind `window.improvedbroccoli.capsLift` (KaDesk's decision 59 points 5 to 7; Kenning's decision 55), with Electron's parts passed in, so they are tested in Node (`main.ts`
 * wires the real ones). The page reads the state and, after its own confirmation, asks to lift or restore the caps; main acts on the request (the tray works too). Each
 * handler checks its sender first; an untrusted sender, a holder that isn't built yet, or an unexpected throw answers the safe value (`null` for the state, 'refused' for a
 * lift, `false` for a restore), and a throw logs one fixed phrase, never the error's text. A lift is refused while the app is quitting (and by the holder while a press of
 * the kill switch is under way, decision 43); a restore is the safe direction and is never refused. Arguments from the page are ignored.
 */
import type { CapsLiftState } from '@improvedbroccoli/protocol';
import type { CapsLiftHolder } from './caps-lift-holder';

export const CAPS_LIFT_STATE_CHANNEL = 'improvedbroccoli:caps-lift:state';
export const CAPS_LIFT_LIFT_CHANNEL = 'improvedbroccoli:caps-lift:lift';
export const CAPS_LIFT_RESTORE_CHANNEL = 'improvedbroccoli:caps-lift:restore';
/** Main sends the state to the main window on this channel at every change. */
export const CAPS_LIFT_BROADCAST_CHANNEL = 'improvedbroccoli:caps-lift-state';

export interface CapsLiftHandlerDeps<E> {
  /** `ipcMain.handle`. */
  handle: (channel: string, listener: (event: E, ...args: unknown[]) => unknown) => void;
  /** The sender check (see `isTrustedMainEvent` in `url-guard.ts`). */
  isTrusted: (event: E) => boolean;
  /** The lift's holder, or undefined until it is built. */
  holder: () => CapsLiftHolder | undefined;
  /** One fixed line per unexpected failure (never the error's text). */
  log?: (line: string) => void;
  /** True once a quit has begun: a lift is refused then. */
  quitting: () => boolean;
}

/** Registers the handlers behind `window.improvedbroccoli.capsLift`: the state, lift and restore. */
export function registerCapsLiftHandlers<E>({ handle, isTrusted, holder, log, quitting }: CapsLiftHandlerDeps<E>): void {
  const logFixed = (channel: string): void => {
    try {
      log?.(`${channel} failed unexpectedly`);
    } catch {
      // a logger that throws must not change the answer
    }
  };

  handle(CAPS_LIFT_STATE_CHANNEL, (e): CapsLiftState | null => {
    try {
      if (!isTrusted(e)) return null;
      const h = holder();
      if (!h) return null;
      return h.state();
    } catch {
      logFixed(CAPS_LIFT_STATE_CHANNEL);
      return null;
    }
  });

  handle(CAPS_LIFT_LIFT_CHANNEL, (e): 'lifted' | 'refused' => {
    try {
      if (!isTrusted(e)) return 'refused';
      const h = holder();
      if (!h) return 'refused';
      if (quitting()) return 'refused';
      return h.lift() === 'lifted' ? 'lifted' : 'refused';
    } catch {
      logFixed(CAPS_LIFT_LIFT_CHANNEL);
      return 'refused';
    }
  });

  handle(CAPS_LIFT_RESTORE_CHANNEL, (e): boolean => {
    try {
      if (!isTrusted(e)) return false;
      const h = holder();
      if (!h) return false;
      h.restore('owner');
      return true;
    } catch {
      logFixed(CAPS_LIFT_RESTORE_CHANNEL);
      return false;
    }
  });
}
