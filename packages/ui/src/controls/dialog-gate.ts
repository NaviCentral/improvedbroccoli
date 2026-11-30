/**
 * One improvedbroccoli dialog at a time, across all of improvedbroccoli's windows. Zag.js, under Ark UI's dialogs, keeps its layer stack and its focus
 * traps in module-level lists that assume one document, while all of improvedbroccoli's code runs in the main window's page and renders into the
 * pop-outs from there. A modal dialog makes its window ignore clicks, and closing it gives them back only if no other modal dialog is
 * open in any window: two dialogs open in two windows at once would leave one window ignoring every click until a restart.
 *
 * So every dialog claims this gate before it shows, and releases it when it goes. A claim made while another dialog holds the gate is
 * refused, and names the window that dialog is in, so that window can be brought to the front.
 *
 * The logic needs no DOM: all it reads of a window is whether it has closed, and its name.
 */

/** What the gate reads of a window: whether it has closed, and its name (a pop-out's frame name, the one main knows it by). */
export interface DialogWindow {
  readonly closed: boolean;
  readonly name: string;
}

export interface DialogGate {
  /**
   * Gives the gate to dialog `id`, which is to open in `win`, and returns undefined. While another dialog holds the gate, returns the
   * window that dialog is in and changes nothing. A holder whose window has closed (a pop-out closed while its dialog was open) no
   * longer counts, and the holder may claim again (a remount).
   */
  claim(id: string, win: DialogWindow): DialogWindow | undefined;
  /** Frees the gate if dialog `id` holds it; another dialog's claim stays. */
  release(id: string): void;
}

export function createDialogGate(): DialogGate {
  let holder: { id: string; win: DialogWindow } | undefined;
  return {
    claim(id, win) {
      if (holder && holder.id !== id && !holder.win.closed) return holder.win;
      holder = { id, win };
      return undefined;
    },
    release(id) {
      if (holder?.id === id) holder = undefined;
    },
  };
}

/** The gate every dialog shares. There is one, since every window's dialogs run in the main window's page. */
export const dialogGate: DialogGate = createDialogGate();
