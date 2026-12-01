/**
 * The IPC handlers behind `window.improvedbroccoli.killSwitch` (decision 43; docs/stopping.md, "The kill switch"), with Electron's parts passed in,
 * so they are tested in Node (`main.ts` wires the real ones). Every handler checks its sender first. An untrusted sender, a kill switch
 * that isn't built yet, or an unexpected throw answers the fixed "not accepted" value (`null` for the state, `false` for a press), and a throw
 * logs one fixed phrase, never the error's text. Arguments from the page are ignored: the page can only read the state and ask for a press
 * (always from the button). A press answers true when main took it; what the press does after that, the state says.
 */
import type { KillSwitchState } from '@improvedbroccoli/protocol';
import type { KillSwitch } from './kill-switch';

export const KILL_SWITCH_STATE_CHANNEL = 'improvedbroccoli:kill-switch:state';
export const KILL_SWITCH_PRESS_CHANNEL = 'improvedbroccoli:kill-switch:press';
/** Main sends the state to the main window on this channel at every change. */
export const KILL_SWITCH_BROADCAST_CHANNEL = 'improvedbroccoli:kill-switch-state';

export interface KillSwitchHandlerDeps<E> {
  /** `ipcMain.handle`. */
  handle: (channel: string, listener: (event: E, ...args: unknown[]) => unknown) => void;
  /** The sender check (see `isTrustedMainEvent` in `url-guard.ts`). */
  isTrusted: (event: E) => boolean;
  /** The kill switch, or undefined until it is built. */
  killSwitch: () => KillSwitch | undefined;
  /** What main adds to the state the page is answered (the hotkey's status), the same as it adds to the broadcast. Only that key: it can never hide or override the kill switch's own fields. */
  extraState?: () => Pick<KillSwitchState, 'hotkey'>;
  /** One fixed line per unexpected failure (never the error's text). */
  log?: (line: string) => void;
}

/** Registers the two handlers behind `window.improvedbroccoli.killSwitch`. */
export function registerKillSwitchHandlers<E>({ handle, isTrusted, killSwitch, extraState, log }: KillSwitchHandlerDeps<E>): void {
  /** One fixed line for a channel; a logger that throws must not change the answer. */
  const logFailure = (channel: string): void => {
    try {
      log?.(`${channel} failed unexpectedly`);
    } catch {
      // a logger that throws must not change the answer
    }
  };

  /** Registers a handler; an untrusted sender or a kill switch not built answers `fallback`, and so does a throw (only the channel is logged). */
  const guarded = <T>(channel: string, fallback: T, run: (ks: KillSwitch) => T): void =>
    handle(channel, async (e) => {
      try {
        if (!isTrusted(e)) return fallback;
        const ks = killSwitch();
        if (!ks) return fallback;
        return run(ks);
      } catch {
        logFailure(channel);
        return fallback;
      }
    });

  guarded<KillSwitchState | null>(KILL_SWITCH_STATE_CHANNEL, null, (ks) => {
    const state = ks.state();
    let extra: Pick<KillSwitchState, 'hotkey'> = {};
    try {
      extra = extraState?.() ?? {};
    } catch {
      logFailure(KILL_SWITCH_STATE_CHANNEL); // the kill switch's state is still answered, without the hotkey
    }
    return { ...extra, ...state }; // the kill switch's own fields last: what main adds can never hide or override them
  });

  guarded<boolean>(KILL_SWITCH_PRESS_CHANNEL, false, (ks) => {
    ks.press('button'); // the button only asks; main's kill switch does the rest, and its state says how it goes
    return true; // main took the press
  });
}
