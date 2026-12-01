/**
 * The kill switch's tray icon and menu (decisions 41 and 43; docs/stopping.md, "The kill switch", "What sets it off"), with Electron's parts passed in so it is
 * tested in Node (`main.ts` wires the real `Tray` and `Menu`). Money-path code, guarded.
 *
 * The menu's first item, "Kill switch: cancel everything now" (decision 43's 67a), presses at once (it only asks main to press; main's kill switch does the rest). The kill
 * switch never latches, so there is nothing to re-arm. The tooltip and the menu show PRODUCTION (the only environment), whether the run is simulated, STOPPING and what it
 * waits for while a press is under way, and the hotkey's status. Every action is wrapped: a throw is logged as a fixed phrase (never the error's text) and never escapes
 * into Electron.
 *
 * The trading lock and the caps' 24-hour lift are not here: the page's status-line widgets set them, after the page's own confirmation (Kenning's decision 55). In production the
 * orders are live (decision 41), with no switch, so the tray has none either. The tray keeps the kill switch, its state, Show and Quit.
 *
 * A tray that fails is not left stale: an update that fails is retried every 5 s (the latest wanted state, one timer at most) and the tooltip says the kill switch's
 * state is unknown meanwhile; a tray that cannot be built is tried again every 60 s. The timers are passed in, so the tests drive them.
 */
import { type KillSwitchState } from '@improvedbroccoli/protocol';
import { KILL_SWITCH_HOTKEY_LABEL, type HotkeyStatus } from './hotkey';

export interface TrayLike {
  setToolTip(text: string): void;
  setContextMenu(menu: unknown): void;
  on(event: 'click', listener: () => void): void;
  destroy(): void;
}

export interface TrayMenuItem {
  label?: string;
  enabled?: boolean;
  type?: 'separator' | 'normal';
  click?: () => void;
}

export interface KillSwitchTray {
  /** The latest state (null: not known yet) and the hotkey's status. Rebuilds the menu and the tooltip only when their text changes; a failure is retried. Never throws. */
  update(state: KillSwitchState | null, hotkey: HotkeyStatus): void;
  /** Idempotent; never throws. Cancels a retry that is waiting. */
  destroy(): void;
}

/** The kill switch's state not known (main has not said, or the tray's last update failed). */
export const STATUS_UNKNOWN = 'KILL SWITCH STATUS UNKNOWN';
/** The menu's status line while no press is under way (the tooltip then says nothing of the kill switch). */
export const NO_PRESS = 'No press under way';

/**
 * The kill switch's state as words for the tray: STATUS_UNKNOWN for no state, STOPPING and what it waits for while a press is under way, or undefined
 * while none is. Anything but a `stopping` of exactly false counts as a press under way, as everywhere else that reads it.
 */
export function stoppingText(state: KillSwitchState | null): string | undefined {
  if (state === null) return STATUS_UNKNOWN;
  if (state.stopping === false) return undefined;
  switch (state.waitingFor) {
    case 'triggers':
      return 'STOPPING (triggering order groups)';
    case 'cancels':
      return 'STOPPING (cancelling orders)';
    case 'resets':
      return 'STOPPING (resetting order groups)';
    default:
      return 'STOPPING';
  }
}

export function createKillSwitchTray(o: {
  /** `new Tray(nativeImage.createFromDataURL(TRAY_ICON_DATA_URL))`. */
  makeTray: () => TrayLike;
  /** `Menu.buildFromTemplate`. */
  buildMenu: (template: TrayMenuItem[]) => unknown;
  /** Main: `killSwitch.press('tray')`. */
  press: () => void;
  /** Main: shows, restores and focuses the main window. */
  showWindow: () => void;
  /** Main: the ordinary quit. */
  quit: () => void;
  synthetic: boolean;
  log: (line: string) => void;
  /** The first look: main's latest state and the hotkey's status. Without it the kill switch's state is unknown and the hotkey registered. */
  initial?: { state: KillSwitchState | null; hotkey: HotkeyStatus };
  /** Defaults to `setTimeout` (unreferenced). Injected by the tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  /** Defaults to `clearTimeout`. */
  clearTimer?: (t: unknown) => void;
}): KillSwitchTray {
  /** A logger that throws harms nothing. */
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // a line that can't be written is lost; nothing else depends on it
    }
  };

  /** Runs an action: a throw, or a rejected promise, logs the fixed phrase and goes no further. */
  const run = (action: () => unknown, line: string): void => {
    try {
      const r = action() as { then?: unknown } | null | undefined;
      if (r && typeof r.then === 'function') {
        (r as Promise<unknown>).then(undefined, () => log(line));
      }
    } catch {
      log(line);
    }
  };

  const setTimer =
    o.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref();
      return t;
    });
  const clearTimer = o.clearTimer ?? ((t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>));

  const envName = (o.synthetic ? 'SIMULATED ' : '') + 'PRODUCTION';
  const hotkeyDown = `Hotkey ${KILL_SWITCH_HOTKEY_LABEL} unavailable: another program holds it`;

  const tooltipOf = (state: KillSwitchState | null, hotkey: HotkeyStatus): string => {
    const stopping = stoppingText(state);
    return `improvedbroccoli · ${envName}` + (stopping !== undefined ? ` · ${stopping}` : '') + (hotkey === 'unavailable' ? ' · HOTKEY UNAVAILABLE' : '');
  };

  const templateOf = (state: KillSwitchState | null, hotkey: HotkeyStatus): TrayMenuItem[] => [
    { label: 'Kill switch: cancel everything now', click: () => run(o.press, "the tray's kill switch press failed") },
    { label: stoppingText(state) ?? NO_PRESS, enabled: false },
    { label: hotkey === 'unavailable' ? hotkeyDown : `Hotkey: ${KILL_SWITCH_HOTKEY_LABEL}`, enabled: false },
    { type: 'separator' },
    { label: 'Show improvedbroccoli', click: () => run(o.showWindow, "the tray's show window failed") },
    { label: 'Quit improvedbroccoli', click: () => run(o.quit, "the tray's quit failed") },
  ];

  /** The tooltip when an update failed and the tray may show a stale state. */
  const STALE_TOOLTIP = `improvedbroccoli · ${STATUS_UNKNOWN}`;
  const UPDATE_RETRY_MS = 5_000;
  const BUILD_RETRY_MS = 60_000;

  let tray: TrayLike | undefined;
  let destroyed = false;
  /** What main last asked for: an update that failed, and a tray built later, show this. A copy, so a state main goes on changing can't change it. */
  let wanted: {
    state: KillSwitchState | null;
    hotkey: HotkeyStatus;
  } = {
    state: o.initial?.state ? { ...o.initial.state } : null,
    hotkey: o.initial?.hotkey ?? 'registered',
  };
  /** What the tray shows now (the tooltip and the menu's labels and states; undefined: not known, as after a failure): the update that changes nothing is skipped. */
  let shown: string | undefined;
  /** The `Menu` last set, kept until the next one is set in case a menu that is open still uses it. */
  const kept: { menu: unknown } = { menu: undefined };
  /** The one retry timer (a build retry or an update retry; the two never wait together). */
  let timer: { handle: unknown } | undefined;
  /** In a run of failures: logged once, until one succeeds. */
  let updateFailing = false;
  let buildFailing = false;

  const cancelTimer = (): void => {
    if (!timer) return;
    const { handle } = timer;
    timer = undefined;
    try {
      clearTimer(handle);
    } catch {
      log('the tray could not cancel a retry');
    }
  };

  const schedule = (fn: () => void, ms: number): void => {
    cancelTimer(); // at most one timer
    try {
      timer = { handle: setTimer(fn, ms) };
    } catch {
      log('the tray could not schedule a retry');
    }
  };

  /** Shows `wanted`. Never throws; a failure is retried in 5 s. */
  const apply = (): void => {
    if (destroyed || !tray) return;
    const { state, hotkey } = wanted;
    try {
      const tooltip = tooltipOf(state, hotkey);
      const template = templateOf(state, hotkey);
      // The menu can change with the tooltip the same (a hotkey that goes unavailable), so what is compared is both.
      const key = tooltip + '\n' + template.map((m) => `${m.label ?? ''}:${m.enabled === false ? 'off' : 'on'}`).join('\n');
      if (key === shown) return;
      const menu = o.buildMenu(template); // built first: a menu that can't be built leaves the tray as it was
      tray.setToolTip(tooltip);
      tray.setContextMenu(menu);
      shown = key; // only once both are set
      kept.menu = menu;
      cancelTimer();
      if (updateFailing) {
        updateFailing = false;
        log('the tray is updated again');
      }
    } catch {
      shown = undefined; // a half-done update: the next one, whatever its text, writes both again
      if (!updateFailing) {
        updateFailing = true;
        log('the tray could not be updated');
      }
      try {
        tray.setToolTip(STALE_TOOLTIP);
      } catch {
        // nothing more can be done for the tooltip; the retry is next
      }
      schedule(() => {
        timer = undefined;
        apply();
      }, UPDATE_RETRY_MS);
    }
  };

  /** Makes the tray and shows `wanted` in it. Never throws; a tray that can't be made is tried again in 60 s. */
  const build = (): void => {
    if (destroyed) return;
    try {
      tray = o.makeTray();
    } catch {
      if (!buildFailing) {
        buildFailing = true;
        log('the tray could not be created');
      }
      schedule(() => {
        timer = undefined;
        build();
      }, BUILD_RETRY_MS);
      return;
    }
    if (buildFailing) {
      buildFailing = false;
      log('the tray was created after a failed attempt');
    }
    try {
      tray.on('click', () => run(o.showWindow, "the tray's show window failed"));
    } catch {
      log("the tray's click handler could not be added");
    }
    // Built at once with the first look; main's `update()` brings later changes (until the first, the hotkey counts as registered).
    apply();
  };

  build();

  return {
    update(state, hotkey) {
      if (destroyed) return;
      wanted = { state: state ? { ...state } : null, hotkey };
      apply();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelTimer();
      try {
        tray?.destroy();
      } catch {
        log('the tray could not be destroyed');
      }
      tray = undefined;
      kept.menu = undefined;
    },
  };
}
