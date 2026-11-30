/**
 * improvedbroccoli's menus: Ark UI's menu with TradingView's look, for every dropdown and for right-click menus. One list describes a
 * menu (`MenuItem`, menu-items.ts): items (which can show a check or a shortcut), labelled groups of items, message lines, separators
 * and submenus. `Menu` opens it from a button; `ContextMenu` opens the same list at the pointer on a right-click over a surface.
 *
 * It opens in the window its button is in (the surrounding `WindowEnvironment`), and closes on a choice, Escape, a click elsewhere in
 * that window, or that window losing the focus (`useCloseOnWindowBlur`). The arrow keys move through it, the right arrow opens a
 * submenu, and typing jumps to an item.
 *
 * As the packaged checks expect: `testId` names the button and `${testId}-list` the list; each item's `testId` is its `data-testid`
 * (a submenu's list is `${testId}-list` of its item); items are real `<button>`s, so a disabled item is a disabled button; and a
 * checked item has `data-checked`.
 */
import { Menu as Ark, Portal, useMenu, useMenuContext } from '@ark-ui/react';
import { IconCheck, IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import { createContext, useContext, useEffect, useId, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { buttonClass, type ButtonVariant } from './Button';
import { useCloseOnOutsidePress, useCloseOnWindowBlur } from './close-on-blur';
import { ICON_STROKE } from './Icon';
import s from './Menu.module.css';
import { useKeyboardBar } from './keyboard-bar';
import { menuOpened } from './menu-registry';
import { chooseLeaf, focusHolder, focusReturnDue, focusToKeep, focusToRestore, isSubmenuEscape, itemRole, itemValue, menuBusy, OPEN_KEYS, startsInside, SUBMENU_OPEN_KEYS, type MenuItem } from './menu-items';

export type { MenuItem } from './menu-items';

/**
 * Closes the whole chain of menus a list is the root of (the button's or right-click list, with every submenu under it). A choice calls
 * it (`chooseLeaf`), so a choice closes everything at any depth, whichever way it was made (click, Enter, Space) and whether or not the
 * item sits in a group.
 */
const CloseChain = createContext<() => void>(() => undefined);

export interface MenuProps {
  /** What the button shows. */
  label: ReactNode;
  items: MenuItem[];
  /** The hint under the pointer (the button's `title`). */
  title?: string;
  /** The button's name for assistive technology, when its label is only an icon or a dot. */
  ariaLabel?: string;
  testId?: string;
  /** The side of the button the list lines up with. */
  align?: 'start' | 'end';
  /** A small down-arrow after the label, as TradingView's dropdown buttons have. */
  chevron?: boolean;
  variant?: ButtonVariant;
  small?: boolean;
  className?: string;
  /** Told each time the list opens or closes. */
  onOpenChange?: (open: boolean) => void;
}

/**
 * One menu at a time: while `open`, this menu is the registered one (menu-registry.ts), and when another menu opens
 * `close` runs. The registration is dropped on the close and on the unmount. `close` is read through a ref, so the registered
 * function stays valid across renders.
 */
function useOneMenuAtATime(open: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    return menuOpened(() => latest.current());
  }, [open]);
}

export function Menu(props: MenuProps) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const bar = useKeyboardBar<HTMLDivElement>(OPEN_KEYS);
  // The machine runs uncontrolled (as `ContextMenu`'s does; `open` only mirrors it through `onOpenChange`), so that a close can carry
  // Zag.js's own `restoreFocus: false`. In controlled mode (`open` as a prop) Zag.js closes through its `CONTROLLED.CLOSE` event, which
  // always runs `focusTrigger` and has no way to suppress it.
  const onOpenChange = useRef(props.onOpenChange);
  onOpenChange.current = props.onOpenChange;
  const menu = useMenu({
    onOpenChange: (d) => {
      setOpen(d.open);
      onOpenChange.current?.(d.open);
    },
    positioning: { placement: props.align === 'end' ? 'bottom-end' : 'bottom-start', gutter: 4 },
  });
  const close = () => menu.api.setOpen(false);
  // Another menu opened: this one closes without giving the focus back. Zag.js's `focusTrigger` action (menu machine,
  // run on every close of a button's menu) queues a microtask that focuses this menu's button, unless the close event says
  // `restoreFocus: false` (the dismissable layer's outside-press close sends exactly that). Giving it back here is wrong: the menu
  // that took over (a right-click list, say) owns the focus by then, and a late focus on this button counts as "focus went outside"
  // for that list's dismissable layer, which closed it (seen in the packaged app: the interval menu closed 1 ms before the chart's
  // context menu, which closed with it). Every other close (Escape, a choice, a click elsewhere, the window blur) still gives it back.
  useOneMenuAtATime(open, () => menu.service.send({ type: 'CLOSE', restoreFocus: false }));
  useCloseOnWindowBlur(open, button, close);
  useCloseOnOutsidePress(open, button, close, (t) => !!button.current?.contains(t));
  // The list's own notes (`note` headings at its top level) are its description, so a screen reader says them as the list opens: a
  // heading inside a menu is no item, and the arrow keys never reach it.
  const noteBase = useId();
  const noteIds = props.items.flatMap((item, i) => (item.kind === 'heading' && item.note ? [`${noteBase}-note-${i}`] : []));
  return (
    <CloseChain.Provider value={close}>
      <Ark.RootProvider value={menu} lazyMount unmountOnExit>
        <Ark.Trigger
          ref={button}
          className={buttonClass(props.variant ?? 'bar', props.small ?? false, props.className)}
          title={props.title}
          aria-label={props.ariaLabel}
          data-testid={props.testId}
          {...bar.triggerProps}
        >
          {props.label}
          {props.chevron && <IconChevronDown className={s.chevron} size={14} stroke={ICON_STROKE} aria-hidden />}
        </Ark.Trigger>
        <Portal>
          <Ark.Positioner>
            <Ark.Content ref={bar.ref} className={s.list} data-testid={props.testId ? `${props.testId}-list` : undefined} aria-describedby={noteIds.length > 0 ? noteIds.join(' ') : undefined}>
              <MenuItems items={props.items} noteBase={noteBase} />
            </Ark.Content>
          </Ark.Positioner>
        </Portal>
      </Ark.RootProvider>
    </CloseChain.Provider>
  );
}

export interface ContextMenuProps {
  items: MenuItem[];
  /** The surface the right-click is taken over. Everything inside it opens the menu, and the browser's own menu does not show. */
  children: ReactNode;
  /** The class of the wrapping `div`. Without one the wrapper takes no space of its own (`display: contents`); a surface that must fill its parent passes its own sizing. */
  className?: string;
  /** `${testId}` is the wrapping `div`'s `data-testid`, and `${testId}-list` the list's. */
  testId?: string;
  /** The list's name for assistive technology. */
  ariaLabel?: string;
  /** Runs on the right-click, before the menu opens, so that the surface can note what was under the pointer and give `items` to match. */
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
}

/**
 * The same menu as `Menu`, opened at the pointer by a right-click on `children`. It closes as `Menu` does: a choice (unless the item
 * keeps it open), Escape, a click elsewhere in the window, and the window losing the focus. Like `Menu` it opens in the window the
 * surface is in, so it goes where the panel's `WindowEnvironment` is (every panel is in one).
 *
 * Ark UI's machine runs uncontrolled here (its context trigger sets the point the list opens at), and its `api` closes it on a window
 * blur. The wrapper overrides the `user-select: none` that Ark UI's trigger sets, so the surface's text can still be selected.
 */
export function ContextMenu(props: ContextMenuProps) {
  const [open, setOpen] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  // The right-click menu opens from the pointer, so its list starts without the keyboard bar.
  const bar = useKeyboardBar<HTMLDivElement>([]);
  // The element that had the focus when the right-click began, to give it back when the menu closes.
  const saved = useRef<Element | null>(null);
  // Whether the menu has really opened and not yet closed.
  const opened = useRef(false);
  // Whether a press cancelled a waiting focus return and has not yet opened the menu: the return is then owed if the
  // press ends without opening it (a touch tap that closed the open menu and lifted before the long-press completed).
  const owed = useRef(false);
  const pending = useRef<{ win: Window; frame: number } | null>(null);
  /** Returns whether a focus return was waiting. */
  const cancelRestore = () => {
    const waiting = pending.current !== null;
    if (pending.current) pending.current.win.cancelAnimationFrame(pending.current.frame);
    pending.current = null;
    return waiting;
  };
  // An unmount in the middle of a close must not leave the deferred focus call behind.
  useEffect(() => () => void cancelRestore(), []);
  const menu = useMenu({
    onOpenChange: (d) => {
      setOpen(d.open);
      if (d.open) {
        opened.current = true;
        // The menu is open again and gives the focus back on its own close.
        owed.current = false;
        return;
      }
      // Zag.js reports a close for a touch long-press lifted or moved before it completed (`cancelOpenTransition`): the menu never
      // opened, so there is no focus to give back, unless that press cancelled a return still waiting.
      const was = opened.current;
      const debt = owed.current;
      opened.current = false;
      owed.current = false;
      if (focusReturnDue(was, debt)) giveFocusBack();
      else saved.current = null;
    },
    'aria-label': props.ariaLabel,
    positioning: { placement: 'bottom-start', gutter: 0 },
  });
  /**
   * Zag.js gives the focus back to the trigger only for a button's menu (its `focusTrigger` returns at once for a menu opened at a
   * point), so after a right-click menu closes (Escape, a choice, a press elsewhere) the focus is on the page and the panel's keys
   * stop working. This gives it back after the closing has settled, but only if nothing else has taken it since: a click
   * on something focusable, or a choice that opened a dialog, keeps its own focus.
   */
  function giveFocusBack() {
    const doc = surface.current?.ownerDocument;
    const win = doc?.defaultView;
    const target = saved.current;
    if (!doc || !win || !target) {
      saved.current = null;
      return;
    }
    cancelRestore();
    // Two animation frames, for the list's removal: Zag.js does not move the focus itself for a menu opened at a point (its
    // `focusTrigger` returns at once), and the presence machine unmounts the list a frame after the close, so two frames give margin.
    // The closing list may still hold the focus meanwhile (a submenu's list is inside the root's React tree, though in the DOM it is
    // portalled, so it unmounts with it), and focus in a closing list is not "taken by something else": that list is about to go. In a
    // pop-out the list's removal runs on the main window's frame clock (Zag.js's presence uses the
    // global `requestAnimationFrame`) while this return waits on the pop-out's, so the two frames are a margin, not a guarantee; the
    // closing-list exemption (`focusHolder`) is what keeps the outcome safe. A throttled main window is left as it is.
    const settle = () => {
      pending.current = null;
      saved.current = null;
      const active = doc.activeElement;
      const back = focusToRestore(target, focusHolder(active), doc.body);
      (back as HTMLElement | null)?.focus?.({ preventScroll: true });
    };
    pending.current = { win, frame: win.requestAnimationFrame(() => (pending.current = { win, frame: win.requestAnimationFrame(settle) })) };
  }
  useCloseOnWindowBlur(open, surface, () => menu.api.setOpen(false));
  useCloseOnOutsidePress(open, surface, () => menu.api.setOpen(false));
  // When another menu opens this one closes through the machine, so `onOpenChange` runs its usual close, giving the focus back too.
  // That return cannot steal the focus from the menu that took over: `settle` gives it back only when the focus is on
  // the page, and the new menu's list (open, so not a `focusHolder` exemption) or its button holds it by then; and a close that never
  // followed a real open returns nothing (`focusReturnDue`).
  useOneMenuAtATime(open, () => menu.api.setOpen(false));
  const trigger = menu.api.getContextTriggerProps();
  // Only a press that began inside the surface counts: React's events bubble through portals, so a right-click or a
  // long-press in a nested menu's list would otherwise reach these handlers and open this menu too. The opening
  // handlers are guarded; the cancelling ones (move, up, cancel) only stop a long-press that has begun, so they pass as they are.
  // An event from outside is left alone, native default included.
  const begin = (e: { currentTarget: unknown; target: unknown }) => {
    if (!startsInside(e.currentTarget as HTMLElement, e.target)) return false;
    // A second right-click while the menu is open, or just closed with its focus not yet given back, keeps the element saved at the
    // first: Zag.js keeps the menu open and moves it, and the focus is by then in the list or on the page. So does a
    // second `begin` in one touch press, after the first already cancelled the waiting return and owed it.
    const keep = menuBusy(opened.current, pending.current !== null, owed.current);
    if (cancelRestore()) owed.current = true;
    const doc = surface.current?.ownerDocument;
    saved.current = focusToKeep(saved.current, keep, doc?.activeElement, doc?.body);
    return true;
  };
  return (
    <CloseChain.Provider value={() => menu.api.setOpen(false)}>
      {/* The surface takes the right-click through Ark UI's context-trigger props, but is not inside the menu's provider: a `Menu` among
          its children would otherwise find this menu as its parent, and Zag.js would treat that `Menu` as a submenu
          of this one (Escape, ArrowLeft and the closing of a choice then went to the wrong menu). */}
      <div
        {...trigger}
        onPointerDown={(e) => {
          if (e.pointerType !== 'mouse' && begin(e)) trigger.onPointerDown?.(e);
        }}
        ref={surface}
        className={props.className ?? s.surface}
        data-testid={props.testId}
        onContextMenu={(e) => {
          if (!begin(e)) return;
          props.onContextMenu?.(e);
          trigger.onContextMenu?.(e);
        }}
        style={{ ...trigger.style, userSelect: 'auto', WebkitUserSelect: 'auto' }}
      >
        {props.children}
      </div>
      <Ark.RootProvider value={menu} lazyMount unmountOnExit>
        <Portal>
          <Ark.Positioner>
            <Ark.Content ref={bar.ref} className={s.list} data-testid={props.testId ? `${props.testId}-list` : undefined}>
              <MenuItems items={props.items} />
            </Ark.Content>
          </Ark.Positioner>
        </Portal>
      </Ark.RootProvider>
    </CloseChain.Provider>
  );
}

/**
 * `path`: the positions of the groups `items` are in, so that no two items of a list share a value (`itemValue`). `noteBase`: given for a
 * button's list at its top level, whose `note` headings take their ids from it for the list's description.
 */
function MenuItems({ items, path = [], noteBase }: { items: MenuItem[]; path?: readonly number[]; noteBase?: string }) {
  const closeAll = useContext(CloseChain);
  return (
    <>
      {items.map((item, i) => {
        if (item.kind === 'separator') return <Ark.Separator key={i} className={s.separator} />;
        if (item.kind === 'heading')
          return (
            <div key={i} id={item.note && noteBase ? `${noteBase}-note-${i}` : undefined} className={item.note ? s.note : s.heading} role="presentation">
              {item.label}
            </div>
          );
        // A labelled group: Ark UI gives the group `role="group"` and `aria-labelledby` the label, so a screen reader reads the label with the items.
        if (item.kind === 'group')
          return (
            <Ark.ItemGroup key={i}>
              <Ark.ItemGroupLabel className={s.heading}>{item.label}</Ark.ItemGroupLabel>
              <MenuItems items={item.items} path={[...path, i]} />
            </Ark.ItemGroup>
          );
        if (item.kind === 'submenu') return <Submenu key={i} item={item} />;
        // An item that can be checked says whether it is, for assistive technology and for the checks (`data-checked`). Ark UI's own
        // role gives way to the button's (its props win the merge), and Zag.js finds items by any role that starts with "menuitem".
        // A set of radio items is the items of one menu or group that carry `radio`: one choice of several.
        const checkable = item.checked !== undefined;
        return (
          <Ark.Item key={i} value={itemValue([...path, i])} asChild disabled={item.disabled} closeOnSelect={!item.keepOpen} onSelect={chooseLeaf(item, closeAll)}>
            <button
              type="button"
              className={s.item}
              data-testid={item.testId}
              disabled={item.disabled}
              role={itemRole(item)}
              aria-checked={checkable ? item.checked : undefined}
              data-checked={item.checked ? '' : undefined}
            >
              <span className={s.check}>{item.checked ? <IconCheck size={16} stroke={2} aria-hidden /> : null}</span>
              <span className={s.label}>{item.label}</span>
              {item.shortcut !== undefined && <span className={s.shortcut}>{item.shortcut}</span>}
            </button>
          </Ark.Item>
        );
      })}
    </>
  );
}

/**
 * A submenu: its own Ark UI root (its machine is a child of the list it is in) with a trigger item. Escape closes only this submenu
 * and gives the focus back to the list that opened it (`SubmenuEscape`); the left arrow does the same through Zag.js.
 */
function Submenu({ item }: { item: Extract<MenuItem, { kind: 'submenu' }> }) {
  const content = useRef<HTMLDivElement>(null);
  const bar = useKeyboardBar<HTMLDivElement>(SUBMENU_OPEN_KEYS, content);
  return (
    <Ark.Root lazyMount unmountOnExit positioning={{ placement: 'right-start', gutter: 2 }}>
      {/* A disabled submenu: Zag.js checks the button's own `disabled` before it opens anything. */}
      <Ark.TriggerItem asChild {...bar.triggerProps}>
        <button type="button" className={s.item} data-testid={item.testId} disabled={item.disabled}>
          <span className={s.check} />
          <span className={s.label}>{item.label}</span>
          <IconChevronRight className={s.more} size={14} stroke={ICON_STROKE} aria-hidden />
        </button>
      </Ark.TriggerItem>
      <Portal>
        <Ark.Positioner>
          <Ark.Content ref={bar.ref} className={s.list} data-testid={item.testId ? `${item.testId}-list` : undefined}>
            <SubmenuEscape content={content} />
            <MenuItems items={item.items} />
          </Ark.Content>
        </Ark.Positioner>
      </Portal>
    </Ark.Root>
  );
}

/**
 * Escape in a submenu that holds the focus closes that submenu alone and moves the focus to the list it opened from (the item that
 * opened it stays highlighted there); the next Escape then closes that list. Zag.js's own Escape handler closes the root of the whole
 * chain from any submenu (`onEscapeKeyDown` in its menu machine calls `closeRootMenu`), and it can't be told not to, so this runs
 * first: a capture listener on the submenu's window (a pop-out is its own window) takes the key before Zag.js's listener on the
 * document sees it. It renders inside the submenu's content, so it exists only while the submenu is open.
 */
function SubmenuEscape({ content }: { content: RefObject<HTMLElement | null> }) {
  const api = useMenuContext();
  const latest = useRef(api);
  latest.current = api;
  useEffect(() => {
    const el = content.current;
    const doc = el?.ownerDocument;
    const win = doc?.defaultView;
    if (!el || !doc || !win) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isSubmenuEscape(e, el.contains(doc.activeElement))) return;
      e.stopPropagation();
      e.preventDefault();
      const menu = latest.current;
      menu.setOpen(false);
      // The list that opened this submenu: the content holding the item that is this submenu's trigger (Zag.js's ArrowLeft focuses it too).
      doc.getElementById(menu.getTriggerProps().id ?? '')?.closest<HTMLElement>('[role=menu]')?.focus({ preventScroll: true });
    };
    win.addEventListener('keydown', onKey, true);
    return () => win.removeEventListener('keydown', onKey, true);
  }, [content]);
  return null;
}
