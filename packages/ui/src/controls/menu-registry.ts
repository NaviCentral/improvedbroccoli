/**
 * One menu at a time: opening any menu closes whichever other menu is open. The slot is one module-level value, and the
 * main window and every pop-out run in this one JavaScript context (a pop-out is a window of the same renderer), so the rule holds
 * across windows without any message passing. `Menu` and `ContextMenu` (Menu.tsx) register while open; submenus belong to their
 * root's chain and do not.
 */

/** The menu that is open: a token for the registration, and what closes it. */
let current: { close: () => void } | null = null;

/**
 * Notes that a menu has opened and closes the one that was open (calling its `close`). Returns a `release` to call when this menu
 * closes or unmounts: it forgets this menu only if it is still the open one, so the release of a menu that another has since
 * replaced does nothing and leaves the newer one registered.
 */
export function menuOpened(close: () => void): () => void {
  const mine = { close };
  const before = current;
  // Registered first: the close of the earlier menu runs its release, which must find this one in the slot and leave it.
  current = mine;
  before?.close();
  return () => {
    if (current === mine) current = null;
  };
}
