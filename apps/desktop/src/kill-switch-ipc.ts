/**
 * The IPC handlers behind `window.improvedbroccoli.killSwitch` (docs/stopping.md, "The kill switch and the latch"), with Electron's parts passed in,
 * so they are tested in Node (`main.ts` wires the real ones). Every handler checks its sender first. An untrusted sender, a kill switch
 * that isn't built yet, or an unexpected throw answers the fixed "not accepted" value (`null`, or `false` for a press), and a throw logs one
 * fixed phrase, never the error's text. Arguments from the page are ignored: the page can only ask for a press (always from the button)
 * or a re-arm, which main confirms in a native box of its own. A press answers whether the kill switch is latched afterwards.
 */
import type { KillSwitchState, RearmOutcome } from '@improvedbroccoli/protocol';
import type { KillSwitch } from './kill-switch';

export const KILL_SWITCH_STATE_CHANNEL = 'improvedbroccoli:kill-switch:state';
export const KILL_SWITCH_PRESS_CHANNEL = 'improvedbroccoli:kill-switch:press';
export const KILL_SWITCH_REARM_CHANNEL = 'improvedbroccoli:kill-switch:rearm';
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

/** Registers the three handlers behind `window.improvedbroccoli.killSwitch`. */
export function registerKillSwitchHandlers<E>({ handle, isTrusted, killSwitch, extraState, log }: KillSwitchHandlerDeps<E>): void {
  /** Registers a handler; an untrusted sender or a kill switch not built answers `fallback`, and so does a throw (only the channel is logged). */
  /** One fixed line for a channel; a logger that throws must not change the answer. */
  const logFailure = (channel: string): void => {
    try {
      log?.(`${channel} failed unexpectedly`);
    } catch {
      // a logger that throws must not change the answer
    }
  };

  const guarded = <T>(channel: string, fallback: T, run: (ks: KillSwitch) => T | Promise<T>): void =>
    handle(channel, async (e) => {
      try {
        if (!isTrusted(e)) return fallback;
        const ks = killSwitch();
        if (!ks) return fallback;
        return await run(ks);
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
      logFailure(KILL_SWITCH_STATE_CHANNEL); // the latch is still answered, without the hotkey
    }
    return { ...extra, ...state }; // the kill switch's own fields last: what main adds can never hide or override them
  });

  guarded<boolean>(KILL_SWITCH_PRESS_CHANNEL, false, async (ks) => {
    await ks.press('button'); // the button only asks; main does the latching
    return ks.state().latched; // true means latched, not merely that the request was accepted
  });

  guarded<RearmOutcome | null>(KILL_SWITCH_REARM_CHANNEL, null, (ks) => ks.rearm());
}
