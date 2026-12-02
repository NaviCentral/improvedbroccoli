/**
 * The quit gate (docs/desktop.md, "Keys" and "Shutting down"): while a key setup is between the first key made on Kalshi and both
 * stored, quitting would leave unused keys on the owner's Kalshi account (the clean-up can't run in a process that is gone), so the
 * owner is asked first, in a native box that defaults to staying. Pure decisions around injected functions, so the rules are tested
 * without Electron.
 *
 * The rules:
 * - while no setup runs, a quit goes on at once;
 * - while one runs, one box at a time, defaulting to staying; "Quit anyway" goes on with the quit, "Keep waiting" changes nothing;
 * - a session end never waits and never asks, and a quit already under way (started, or flushing) isn't asked again;
 * - a box that can't be shown means quit (a quit is never stuck);
 * - if the setup finishes while the box is open, the answer is acted on as the owner's original intent: a quit still goes on, since
 *   nothing can be left behind any more;
 * - `requestUserQuit` asks through `mayQuitDuringSetup`, which is also callable on its own and never calls `startQuit` itself;
 * - a `startQuit` that throws is caught and logged as one fixed line.
 */

/** The native box's options. The text is fixed (pinned by a test) so the owner always reads the same words. */
export interface QuitBoxOptions {
  type: 'warning';
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: boolean;
}

export const QUIT_BOX_TITLE = 'improvedbroccoli';
export const QUIT_BOX_MESSAGE = 'improvedbroccoli is creating your keys.';
export const QUIT_BOX_DETAIL = "Quitting now may leave unused keys on your Kalshi account, which you would delete on Kalshi's API keys page. Quit anyway?";
export const QUIT_BOX_KEEP_WAITING = 'Keep waiting';
export const QUIT_BOX_QUIT_ANYWAY = 'Quit anyway';
/** The box that can't be shown: the one line logged before the quit goes on. */
export const QUIT_BOX_FAILED_LOG = 'could not ask about the key setup; quitting';
/** The quit that could not be started: the one line logged instead of an unhandled rejection. */
export const QUIT_START_FAILED_LOG = 'could not start the quit';

/** The key setup's box. */
export const QUIT_BOX: QuitBoxOptions = {
  type: 'warning',
  title: QUIT_BOX_TITLE,
  message: QUIT_BOX_MESSAGE,
  detail: QUIT_BOX_DETAIL,
  buttons: [QUIT_BOX_KEEP_WAITING, QUIT_BOX_QUIT_ANYWAY],
  defaultId: 0, // "Keep waiting"
  cancelId: 0, // closing the box, or Escape, also keeps waiting
  noLink: true,
};

/** The index of "Quit anyway" in `QUIT_BOX.buttons`. */
const QUIT_ANYWAY = 1;

export interface QuitGateDeps {
  /** Whether a key setup is at a point where a quit could leave keys on Kalshi. */
  setupInProgress: () => boolean;
  /** Shows the native box; resolves with the index of the button chosen. May reject. */
  showBox: (options: QuitBoxOptions) => Promise<number>;
  /** A session end (log off, restart, shutdown) has begun: never asked, never held up. */
  sessionEnding: () => boolean;
  /** A shutdown has begun. */
  started: () => boolean;
  /** The page is being asked to flush what it holds: a quit is under way. */
  flushing: () => boolean;
  /** Goes on with the ordinary quit (which itself ignores a quit already under way). */
  startQuit: () => void;
  /** Logs one fixed line (main adds its prefix). */
  log: (line: string) => void;
}

export interface QuitGate {
  /**
   * Resolves true when a quit may go on: no setup is running, or the owner chose "Quit anyway", or the setup finished while the box
   * was open, or the box could not be shown. False when the owner keeps waiting and the setup still runs, or a box is already open
   * (one at a time). Only `requestUserQuit` uses it.
   */
  mayQuitDuringSetup: () => Promise<boolean>;
  /** Every quit the owner starts comes through here. */
  requestUserQuit: () => void;
}

export function createQuitGate(deps: QuitGateDeps): QuitGate {
  let asking = false;

  async function mayQuitDuringSetup(): Promise<boolean> {
    if (!deps.setupInProgress()) return true;
    if (asking) return false;
    asking = true;
    try {
      const response = await deps.showBox({ ...QUIT_BOX, buttons: [...QUIT_BOX.buttons] });
      if (response === QUIT_ANYWAY) return true;
      // "Keep waiting": the owner was quitting, so if the setup finished while the box was open nothing can be left behind any more.
      return !deps.setupInProgress();
    } catch {
      deps.log(QUIT_BOX_FAILED_LOG);
      return true;
    } finally {
      asking = false;
    }
  }

  /** Goes on with the quit; a `startQuit` that throws is logged (one fixed line), never an unhandled rejection or a thrown event. */
  function goOn(): void {
    try {
      deps.startQuit();
    } catch {
      deps.log(QUIT_START_FAILED_LOG);
    }
  }

  function requestUserQuit(): void {
    if (deps.started() || deps.sessionEnding() || deps.flushing() || asking) return;
    if (!deps.setupInProgress()) return goOn();
    void mayQuitDuringSetup().then((go) => {
      if (go) goOn(); // "Keep waiting" drops the quit: nothing was closed
    });
  }

  return { mayQuitDuringSetup, requestUserQuit };
}
