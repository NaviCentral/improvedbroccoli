/**
 * The item model of improvedbroccoli's menus, and the plain logic on it, kept apart from the component so that Node tests
 * can reach it. `Menu` and `ContextMenu` (Menu.tsx) draw it.
 */
import type { ReactNode } from 'react';

export type MenuItem =
  /**
   * `keepOpen`: the menu stays open after a choice (a list of checks to switch on and off). `shortcut`: the keys shown at its right.
   * `radio`: with `checked` given, the item is one choice of several and is announced so; the radio items of one menu or
   * group are the items of that set, so a set sits in its own menu or group and every item of it carries `radio`.
   */
  | { kind?: 'item'; label: ReactNode; onSelect: () => void; disabled?: boolean; checked?: boolean; radio?: boolean; testId?: string; keepOpen?: boolean; shortcut?: string }
  | { kind: 'separator' }
  /**
   * A line that is not an item, for a message ("No lists yet", "Loading lists…"). It is not read as the name of the items below it:
   * a label for items is a `group`. `note`: a sentence rather than a label (a warning that a file was damaged),
   * drawn in sentence case and wrapped to the menu's width; at the top level of a button's menu (`Menu`), also given to assistive technology
   * as the list's description (in a group, a submenu or a right-click menu it is drawn only).
   */
  | { kind: 'heading'; label: string; note?: boolean }
  /** Items under a label: a screen reader announces the label with each of them, and the label looks like a heading. */
  | { kind: 'group'; label: string; items: MenuItem[] }
  | { kind: 'submenu'; label: ReactNode; items: MenuItem[]; disabled?: boolean; testId?: string };

/** The kind of an item that has none given. */
export function itemKind(item: MenuItem): NonNullable<MenuItem['kind']> {
  return item.kind ?? 'item';
}

/**
 * The ARIA role of an item that can be checked: `menuitemradio` for one choice of several (`radio`), `menuitemcheckbox`
 * for a switch, and none for an item that cannot be checked (its button keeps Ark UI's `menuitem`). Zag.js finds items by any role
 * that starts with "menuitem", so the choice changes nothing else.
 */
export function itemRole(item: { checked?: boolean; radio?: boolean }): 'menuitemradio' | 'menuitemcheckbox' | undefined {
  if (item.checked === undefined) return undefined;
  return item.radio ? 'menuitemradio' : 'menuitemcheckbox';
}

/**
 * Ark UI finds the items of a list by `value`, and the highlight and the typed-letter jump go by it, so each item needs its own: the
 * position in the list, with the position of every group it is in ("item-2-0": the first item of the third entry, a group). A
 * submenu is its own list (its own Ark UI root), so its items count from 0 again.
 */
export function itemValue(path: readonly number[]): string {
  return `item-${path.join('-')}`;
}

/** The items a person can choose, in the order shown, with those inside groups lifted out: a submenu counts as one, its items are not entered. */
export function flattenItems(items: readonly MenuItem[]): MenuItem[] {
  const out: MenuItem[] = [];
  for (const item of items) {
    const kind = itemKind(item);
    if (kind === 'group') out.push(...flattenItems((item as Extract<MenuItem, { kind: 'group' }>).items));
    else if (kind === 'item' || kind === 'submenu') out.push(item);
  }
  return out;
}

/**
 * What choosing a leaf runs. The whole chain of menus (the button's or right-click list and every submenu open under it) closes first,
 * unless the item keeps it open, and then the item's own action runs. improvedbroccoli closes the chain itself, from the root, rather than leaving
 * it to Ark UI: Zag.js climbs from a submenu to "the root" through the parent each machine was given when it mounted, and a choice by
 * Enter two levels down (and a choice in a group) did not reach it in the packaged checks.
 */
export function chooseLeaf(item: { onSelect: () => void; keepOpen?: boolean }, closeAll: () => void): () => void {
  return () => {
    if (!item.keepOpen) closeAll();
    item.onSelect();
  };
}

/**
 * Whether a key press is an Escape that closes the submenu holding the focus (WAI-ARIA's menu pattern: the menu that has the focus
 * closes, and its parent stays). Ark UI closes the whole chain from a submenu on Escape, so improvedbroccoli takes this key itself.
 */
export function isSubmenuEscape(event: { key: string; defaultPrevented: boolean; isComposing: boolean }, focusInSubmenu: boolean): boolean {
  return event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && focusInSubmenu;
}

/**
 * Whether an event began inside the surface of a right-click menu. React's synthetic events bubble through portals, so
 * a right-click or long-press inside a nested menu's list (drawn in a portal) reaches the surface's handlers
 * even though its DOM target is not in the surface; those must not open the surface's own menu. `surface.contains` is a DOM check, so
 * it sees the real tree. No `instanceof`: the nodes may belong to another window's realm.
 */
export function startsInside(surface: { contains(node: never): boolean } | null | undefined, target: unknown): boolean {
  if (!surface || target === null || typeof target !== 'object') return false;
  return surface.contains(target as never);
}

/** The element that has the focus, or `null` when it is the page itself (nothing there to give back). */
export function focusToSave<T>(active: T | null | undefined, body: T | null | undefined): T | null {
  return active == null || active === body ? null : active;
}

/**
 * Which element to give the focus back to when a right-click menu has closed. Zag.js gives the focus back to the
 * trigger only for a button's menu, so after a right-click menu closes the focus is on the page (`body`). The saved element gets it
 * back only if it still exists and nothing else has taken the focus meanwhile: a click on something focusable, or a choice that opened
 * a dialog, keeps its own focus. `null` means leave the focus alone.
 */
export function focusToRestore<T extends { isConnected: boolean }>(saved: T | null | undefined, active: T | null | undefined, body: T | null | undefined): T | null {
  if (!saved || !saved.isConnected || saved === body) return null;
  const nothingElseHasIt = active == null || active === body || !active.isConnected;
  return nothingElseHasIt ? saved : null;
}

/**
 * Whether a right-click menu is busy as a right-click begins: it is open, or it has just closed and its
 * focus return is still waiting (`waiting`), or a press cancelled that return and it is still owed (`owed`). A second
 * `begin` in one touch press (a native `contextmenu` during a long press, after the first pointerdown already cancelled the waiting
 * return and marked it owed) must not save the focus again, so a debt counts as busy.
 */
export function menuBusy(opened: boolean, waiting: boolean, owed: boolean): boolean {
  return opened || waiting || owed;
}

/**
 * The element to give the focus back to later, as a right-click begins. A second right-click while the menu is open
 * (or has only just closed and the focus has not been given back yet) keeps the element saved at the first one: by then the focus
 * is in the menu's list or on the page, and saving that would lose the surface's own element.
 */
export function focusToKeep<T>(kept: T | null | undefined, busy: boolean, active: T | null | undefined, body: T | null | undefined): T | null {
  if (busy && kept != null) return kept;
  return focusToSave(active, body);
}

/** What marks a menu's list (Ark UI's). The outside-press hook (close-on-blur.ts) shares it, so the two cannot drift. */
export const MENU_LIST_SELECTOR = '[data-scope="menu"][data-part="content"]';

/** What marks a select's list (Ark UI's), for the keyboard bar (keyboard-bar.ts). */
export const SELECT_LIST_SELECTOR = '[data-scope="select"][data-part="content"]';

/**
 * A menu list that is closing. Zag.js's `getContentProps` gives a list `data-state="closed"` as soon as the menu closes
 * and "open" while it is open, and the list stays in the page until the presence machine unmounts it a frame later.
 */
export const CLOSING_MENU_LIST_SELECTOR = `${MENU_LIST_SELECTOR}[data-state="closed"]`;

/**
 * The element that has the focus after a right-click menu closed, for `focusToRestore`, or `null` when what has it is a closing menu
 * list. A list that holds the focus just after this menu closed is this chain's own (the root's, or a submenu's after a choice made
 * there), about to go, so it does not count as something else taking the focus. Only a closing list counts: an open one
 * is another menu that has just opened, and it must keep the focus. `closest` is used, not `instanceof`: in a pop-out
 * the nodes belong to another window's realm.
 */
export function focusHolder<T extends { closest?: (selector: string) => unknown }>(active: T | null | undefined): T | null {
  if (active == null) return null;
  return typeof active.closest === 'function' && active.closest(CLOSING_MENU_LIST_SELECTOR) ? null : active;
}

/**
 * Whether a close of the right-click menu gives the focus back. It does after a real open (`opened`). It also does when
 * the menu never opened but a return was owed (`owed`): a press began while an earlier close's return was still waiting, cancelled it,
 * and then ended (a touch tap lifted before the long-press completed) without opening the menu, so nothing else will ever give it back.
 * A press that does open the menu drops the debt, since the menu gives the focus back when it closes.
 */
export function focusReturnDue(opened: boolean, owed: boolean): boolean {
  return opened || owed;
}

/** The keys that open a button's menu or a select's list from its trigger (Zag.js's own), and a submenu from its trigger item. */
export const OPEN_KEYS: readonly string[] = ['Enter', ' ', 'ArrowDown', 'ArrowUp'];
export const SUBMENU_OPEN_KEYS: readonly string[] = ['Enter', ' ', 'ArrowRight'];
