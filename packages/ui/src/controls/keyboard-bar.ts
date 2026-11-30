/**
 * The bar on the highlighted item of a list used from the keyboard, for every menu, submenu, right-click menu and
 * select. The list carries `data-keys` while the keys are what is in use: from the moment a key opened it (`armed`, set by `triggerProps.onKeyDown`) or any key is pressed in it, until the pointer moves in it. Menu.module.css draws the bar from that attribute, so under
 * the pointer the fill alone shows, as in TradingView. The attribute is set on the element itself, with no state: the lists mount and
 * unmount with their popups, and a re-render of the owner should not cost anything.
 */
import { useCallback, useEffect, useRef, type KeyboardEvent, type MutableRefObject } from 'react';
import { MENU_LIST_SELECTOR, SELECT_LIST_SELECTOR } from './menu-items';

/** A list that can carry the bar: Zag.js's menu and select content (the selectors are shared, so the copies cannot drift). */
const LIST = `${MENU_LIST_SELECTOR}, ${SELECT_LIST_SELECTOR}`;

/**
 * Whether the list `el` was opened from an item of a list that has the bar. A submenu opened from the keyboard
 * (ArrowRight, Enter, Space on its trigger item) is opened by a key that went to the parent list, which holds the keyboard focus
 * (`aria-activedescendant`), never to the trigger item, so the trigger's own key handler can't arm it. Zag.js links a submenu's
 * trigger item to its content with `aria-controls`, equal to the content's `id` (`getTriggerItemProps` and `getContentProps` in
 * menu.connect). The lookup uses the list's own document, since a pop-out is another one. A submenu opened by hovering usually
 * finds the parent without the bar: the pointer moves that bring the pointer onto the trigger item take the parent's bar off, so it
 * starts without it. (Only a parent that has the bar and that no move reached would pass it on, and nothing here rules that out.)
 */
function openedFromKeyList(el: HTMLElement): boolean {
  if (!el.id) return false;
  const opener = Array.from(el.ownerDocument.querySelectorAll('[aria-controls]')).find((t) => t.getAttribute('aria-controls') === el.id);
  return opener?.closest(LIST)?.hasAttribute('data-keys') ?? false;
}

/**
 * The last two pointer positions per document, from one capture listener on its window, added the first time the document is
 * met. Zag.js's own focus tracking (`handlePointerEvent` in @zag-js/focus-visible) skips a trusted pointer move to an unchanged
 * position, and a pointer move to where the pointer already was shouldn't take the bar off either. Whether a list
 * under a resting pointer ever gets such a move is unconfirmed: a probe saw none when a list opened under a resting pointer. The
 * case this covers is one that may exist (a long list scrolled under a resting pointer, say). With no earlier position recorded in
 * the document, the first move counts as a move, as in Zag.js's own tracker. The capture listener on the window
 * runs before the list's own, so `before` is the position before the move the list is handling.
 */
interface PointerMemory {
  last: { x: number; y: number } | null;
  before: { x: number; y: number } | null;
}
const pointers = new WeakMap<Document, PointerMemory>();
function track(doc: Document): PointerMemory | null {
  const known = pointers.get(doc);
  if (known) return known;
  const win = doc.defaultView;
  if (!win) return null;
  const memory: PointerMemory = { last: null, before: null };
  pointers.set(doc, memory);
  win.addEventListener(
    'pointermove',
    (e) => {
      memory.before = memory.last;
      memory.last = { x: e.clientX, y: e.clientY };
    },
    true,
  );
  return memory;
}

export interface KeyboardBar<T extends HTMLElement> {
  /** The list element's ref (give it to Ark UI's `Content`). It stays the same function for the component's life. */
  ref: (el: T | null) => void;
  /** Props for the trigger (the button, or a submenu's trigger item): a key in `openKeys` arms the next list to open as keyboard-used, and any pointer use disarms. */
  triggerProps: {
    onKeyDown: (e: KeyboardEvent) => void;
    onPointerDown: () => void;
    onPointerMove: () => void;
  };
}

/** `forward`: a ref the list element must also be given (a list that already has one for another use). */
export function useKeyboardBar<T extends HTMLElement>(openKeys: readonly string[], forward?: MutableRefObject<T | null>): KeyboardBar<T> {
  const armed = useRef(false);
  const detach = useRef<(() => void) | null>(null);
  const attached = useRef<T | null>(null);
  const ref = useCallback(
    (el: T | null) => {
      if (forward) forward.current = el;
      // Ark UI merges the refs it is given into a new function on each render, so React detaches this ref (null) and attaches it again
      // to the same element every time the list renders. The same element coming back is the same list, whose state stays; only a new
      // element is a list that has just opened. A list that is gone keeps its listeners, which go with it.
      if (!el || el === attached.current) return;
      detach.current?.();
      attached.current = el;
      const set = (on: boolean) => (on ? el.setAttribute('data-keys', '') : el.removeAttribute('data-keys'));
      // The list is new: it starts keyboard-used only if a key opened it, here (`armed`) or in the list it was opened from.
      set(armed.current || openedFromKeyList(el));
      armed.current = false;
      const memory = track(el.ownerDocument);
      const onKey = () => set(true);
      // A move to where the pointer already was is not a move; with no position known before it (the document's first), it is one,
      // as in Zag.js's own tracker, and the capture listener has recorded it.
      const onMove = (e: PointerEvent) => {
        const before = memory?.before;
        if (!before || e.clientX !== before.x || e.clientY !== before.y) set(false);
      };
      el.addEventListener('keydown', onKey);
      el.addEventListener('pointermove', onMove);
      detach.current = () => {
        el.removeEventListener('keydown', onKey);
        el.removeEventListener('pointermove', onMove);
      };
    },
    // `forward` is a ref object, stable for the component's life.
    [],
  );
  // The main document's pointer is followed from the start, so a list's first move has a position to be compared with.
  useEffect(() => {
    if (typeof document !== 'undefined') track(document);
  }, []);
  const triggerProps = useRef<KeyboardBar<T>['triggerProps']>({
    onKeyDown: (e) => {
      track(e.currentTarget.ownerDocument);
      if (openKeys.includes(e.key)) armed.current = true;
    },
    onPointerDown: () => {
      armed.current = false;
    },
    onPointerMove: () => {
      armed.current = false;
    },
  });
  return { ref, triggerProps: triggerProps.current };
}
