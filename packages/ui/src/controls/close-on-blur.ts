/**
 * Closes a popup when its window loses the focus: a click in another improvedbroccoli window, or in another program. Ark UI keeps a menu open
 * then, and a menu left open in a window the owner has moved away from is not how TradingView or a desktop app behaves.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { MENU_LIST_SELECTOR } from './menu-items';

/** While `open`, calls `close` when the window that `anchor` is in loses the focus. */
export function useCloseOnWindowBlur(open: boolean, anchor: RefObject<HTMLElement | null>, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const win = anchor.current?.ownerDocument.defaultView;
    if (!win) return;
    const onBlur = () => latest.current();
    win.addEventListener('blur', onBlur);
    return () => win.removeEventListener('blur', onBlur);
  }, [open, anchor]);
}

/**
 * While `open`, calls `close` on a primary-button press in the window of `anchor` that lands outside every menu list and outside
 * `ignore`'s elements (the button that opens the menu, which toggles it itself). Ark UI does this too, but Zag.js's layer stack drops
 * a press made within two animation frames (the main window's, about 60 ms) of any layer closing (`recentlyRemoved` in
 * `@zag-js/dismissable`'s layer-stack.js, read by `isInNestedLayer`): moving the pointer out of an open submenu closes that submenu,
 * and a click straight after was then ignored by the lists below it, which stayed open (seen in a pop-out). This listener closes the
 * whole chain whatever the layer stack says.
 */
export function useCloseOnOutsidePress(open: boolean, anchor: RefObject<HTMLElement | null>, close: () => void, ignore?: (target: Element) => boolean): void {
  const latest = useRef({ close, ignore });
  latest.current = { close, ignore };
  useEffect(() => {
    if (!open) return;
    const doc = anchor.current?.ownerDocument;
    if (!doc) return;
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      // Not `instanceof Element`: in a pop-out the event's target is not an instance of its own document's `defaultView.Element` (measured).
      const target = e.target as Element | null;
      if (typeof target?.closest !== 'function') return;
      if (target.closest(MENU_LIST_SELECTOR)) return;
      if (latest.current.ignore?.(target)) return;
      latest.current.close();
    };
    doc.addEventListener('pointerdown', onDown, true);
    return () => doc.removeEventListener('pointerdown', onDown, true);
  }, [open, anchor]);
}
