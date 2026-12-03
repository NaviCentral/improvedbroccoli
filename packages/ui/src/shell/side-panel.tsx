/**
 * The side panel (decision 54; docs/plan.md, "The chart-first window, in detail"): a column at the right of the tab host holding what left
 * the tabs, as sections. The models decide everything: side-panel-model.ts the panel's state (collapsed, width, the sections folded shut)
 * and side-panel-registry.ts which sections the active tab has; this draws them.
 *
 * The API for a tab is `PanelSection`: a tab renders `<PanelSection id="book" title="Book">…</PanelSection>` anywhere in its own tree, and
 * the content appears in the panel, in the order the tab's sections registered, while that tab is the active one. The page wraps each tab's
 * pane in a `PanelTabScope` (its tab id) and the whole host in a `PanelHostProvider`; a tab needs only `PanelSection`.
 *
 * Who owns what: the tab keeps its data (polls, state) in its own tree; the section's content is a React portal into the panel's slot for it.
 * The portal is rendered only while the tab is active, the panel is open (not collapsed) and the slot is drawn, so a hidden tab's section
 * content UNMOUNTS (its local state goes; the tab's own state and feeds stay) and mounts again when the tab comes back. A folded section's
 * content stays mounted, hidden. Rendered with no host above it (a tab tested alone), `PanelSection` draws its children in place.
 *
 * The page's own sections (`shared`: the Account, the Favorites, the Detections) are rendered by the page outside any tab and shown on every
 * tab after the tab's own, in the order they registered (side-panel-registry.ts); `except` names a tab one is not shown on. Their content
 * stays mounted across a change of tab (the panel keeps their slots), and unmounts while the panel is collapsed or on the excepted tab.
 *
 * Popped out (decision 54's 167a): the panel is drawn in a second window, the same page in its panel mode. `SidePanel` has three places:
 * `docked` (beside the tab host; its top row has the button that pops it out, `onPopOut`, when the window can), `out` (the main window
 * while the panel is popped out: a thin strip with the button that docks it back; the host is told the panel is `elsewhere`, so every
 * section draws nothing there, though the sections still register and the tabs keep their data) and `window` (the pop-out: the panel
 * fills the window, with no collapse or width handle, and a Dock button).
 *
 * Resizing the sections (the chart-first window's step 6): between each open section that shares the height (open, with a size over 0) and
 * the next such section below, a separator at the upper one's bottom edge drags up and down (or moves by the arrow keys when focused) to move
 * height between the two (`moveSeparator`); a double-click puts both back at their own shares (`resetSizes`). A folded section between them
 * moves along. The weights are the panel's state, so they are saved with the workspace.
 */
import { IconArrowBarToLeft, IconChevronDown, IconChevronLeft, IconChevronRight, IconExternalLink } from '@tabler/icons-react';
import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useSyncExternalStore, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../controls/Button';
import { Icon } from '../controls/Icon';
import {
  isSectionOpen,
  MAX_PANEL_WIDTH,
  MIN_PANEL_WIDTH,
  moveSeparator,
  resetSizes,
  sectionWeight,
  setWidth,
  toggleCollapsed,
  toggleSection,
  type SeparatorSide,
  type SidePanelState,
} from './side-panel-model';
import { PanelRegistry, SHARED_SCOPE, type PanelSectionEntry } from './side-panel-registry';
import s from './SidePanel.module.css';

/** The width a keyboard step moves the handle by. */
const KEY_STEP_PX = 16;

/** A section's React key: its scope and id, so a shared section keeps its element (and its content its mount) across a change of tab. */
const sectionKey = (e: PanelSectionEntry): string => `${e.tabId}\u0000${e.id}`;

interface PanelHost {
  registry: PanelRegistry<HTMLElement>;
  activeTabId: string;
  /** The panel is in the other window: no section draws here. */
  elsewhere: boolean;
}

const HostContext = createContext<PanelHost | null>(null);
const TabScopeContext = createContext<string | null>(null);

const noSubscribe = (): (() => void) => () => undefined;
const zero = (): number => 0;

/** Re-renders the caller whenever the registry changes; harmless with no registry. The registry's pair is bound, so the subscription is kept. */
function useRegistry(registry: PanelRegistry<HTMLElement> | null): void {
  useSyncExternalStore(registry ? registry.subscribe : noSubscribe, registry ? registry.snapshot : zero, zero);
}

/** The page's provider: the one registry, the tab in view, and whether the panel is in the other window. Wraps the tab host and the panel. */
export function PanelHostProvider({
  registry,
  activeTabId,
  elsewhere = false,
  children,
}: {
  registry: PanelRegistry<HTMLElement>;
  activeTabId: string;
  elsewhere?: boolean;
  children: ReactNode;
}): ReactNode {
  const host = useRef<PanelHost>({ registry, activeTabId, elsewhere });
  const h = host.current;
  if (h.registry !== registry || h.activeTabId !== activeTabId || h.elsewhere !== elsewhere) host.current = { registry, activeTabId, elsewhere };
  return <HostContext.Provider value={host.current}>{children}</HostContext.Provider>;
}

/** Names the tab whose tree this is, so its `PanelSection`s register under it. */
export function PanelTabScope({ tabId, children }: { tabId: string; children: ReactNode }): ReactNode {
  return <TabScopeContext.Provider value={tabId}>{children}</TabScopeContext.Provider>;
}

export interface PanelSectionProps {
  id: string;
  title: string;
  /** The page's own section, not a tab's: shown on every tab after the tab's own sections. */
  shared?: boolean;
  /** A shared section's tab where it is not shown (the Account section's: the Account tab). */
  except?: string;
  /**
   * Its share of the panel's height while open, against the other open sections' (a flex weight, 1 by default); 0 takes its content's
   * height (a one-line section). A section the owner works in gets more than one the eye only checks.
   */
  size?: number;
  children: ReactNode;
}

/** A section of the side panel, registered by the tab that renders it, or by the page when `shared` (see the file's note on what mounts when). */
export function PanelSection({ id, title, shared = false, except, size = 1, children }: PanelSectionProps): ReactNode {
  const host = useContext(HostContext);
  const tabScope = useContext(TabScopeContext);
  const tabId = shared ? SHARED_SCOPE : tabScope;
  const registry = host?.registry ?? null;
  const ex = shared ? (except ?? null) : null;
  useRegistry(registry);
  // Registered for as long as the section is mounted (the title as it is then); a changed title or except is re-registered, keeping its place.
  const titleRef = useRef(title);
  titleRef.current = title;
  const exRef = useRef(ex);
  exRef.current = ex;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  useLayoutEffect(() => {
    if (!registry || tabId === null) return undefined;
    registry.register(tabId, id, titleRef.current, exRef.current, sizeRef.current);
    return () => registry.unregister(tabId, id);
  }, [registry, tabId, id]);
  useLayoutEffect(() => {
    if (registry && tabId !== null) registry.register(tabId, id, title, ex, size);
  }, [registry, tabId, id, title, ex, size]);
  if (!registry || tabId === null) return children;
  if (host!.elsewhere) return null;
  // A tab's section shows only while its tab is active; a shared one whenever the panel draws its slot (never on the excepted tab).
  if (!shared && host!.activeTabId !== tabId) return null;
  if (shared && ex !== null && host!.activeTabId === ex) return null;
  const slot = registry.slotOf(tabId, id);
  return slot ? createPortal(children, slot) : null;
}

export interface SidePanelProps {
  registry: PanelRegistry<HTMLElement>;
  activeTabId: string;
  state: SidePanelState;
  onChange(next: SidePanelState): void;
  /** Where the panel is: beside the tab host, popped out (seen from the main window), or the pop-out's own. Docked unless told. */
  place?: 'docked' | 'out' | 'window';
  /** Docked: pops the panel out (absent where the window can't). */
  onPopOut?: () => void;
  /** Out, or in the pop-out: docks the panel back in the main window. */
  onDock?: () => void;
}

/**
 * The panel itself, at the right of the host: nothing when the active tab has no section and the page none shared (the host then takes the
 * full width); otherwise its
 * top edge holds the collapse toggle, its left edge the width handle (a drag, or the arrow keys on the separator), and its sections stack
 * below, each with a fold toggle and a body that scrolls inside itself. Collapsed, it is a thin strip of the sections' titles, each a button
 * that opens the panel again.
 */
export function SidePanel({ registry, activeTabId, state, onChange, place = 'docked', onPopOut, onDock }: SidePanelProps): ReactNode {
  useRegistry(registry);
  const latest = useRef(state);
  latest.current = state;
  const drag = useRef<{ x: number; width: number } | null>(null);
  // A separator's drag: where it began and the two sections either side as they were then (each move is worked from these, on the state as
  // it is now).
  const rowDrag = useRef<{ y: number; upper: SeparatorSide; lower: SeparatorSide } | null>(null);
  // The sections' elements, by section key, for their heights on screen when a separator moves.
  const sectionEls = useRef(new Map<string, HTMLElement>());
  const setSectionEl = useCallback((key: string, el: HTMLElement | null) => {
    if (el) sectionEls.current.set(key, el);
    else sectionEls.current.delete(key);
  }, []);
  // Every hook comes before the early return below: a tab with no sections renders nothing, and the hook count must not change with it.
  const sectionsId = useId();
  const sections = registry.sectionsOf(activeTabId);
  if (place === 'out') {
    return (
      <aside className={`${s.panel} ${s.collapsed}`} aria-label="Side panel" data-testid="side-panel-out">
        <div className={s.top}>
          <Button variant="icon" small aria-label="Dock side panel" title="The side panel is in its own window: put it back here" data-testid="side-panel-dock" onClick={onDock}>
            <Icon icon={IconArrowBarToLeft} size={16} />
          </Button>
        </div>
      </aside>
    );
  }
  if (sections.length === 0) return null;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, width: latest.current.width };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d) return;
    // The handle is on the left edge: dragging left widens the panel.
    onChange(setWidth(latest.current, d.width + (d.x - e.clientX)));
  };
  const onPointerEnd = (e: PointerEvent<HTMLDivElement>): void => {
    if (!drag.current) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onHandleKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    const w = latest.current.width;
    const next = e.key === 'ArrowLeft' ? w + KEY_STEP_PX : e.key === 'ArrowRight' ? w - KEY_STEP_PX : e.key === 'Home' ? MIN_PANEL_WIDTH : e.key === 'End' ? MAX_PANEL_WIDTH : null;
    if (next === null) return;
    e.preventDefault();
    onChange(setWidth(latest.current, next));
  };

  // In the pop-out the panel is the window: never collapsed, as wide as the window.
  const inWindow = place === 'window';

  /** One side of a separator as it is now: the section's id, weight and height on screen; null when it isn't drawn. */
  const sideOf = (e: PanelSectionEntry): SeparatorSide | null => {
    const el = sectionEls.current.get(sectionKey(e));
    return el ? { id: e.id, size: e.size, weight: sectionWeight(latest.current, e.id, e.size), px: el.getBoundingClientRect().height } : null;
  };
  /** The separator between `upper` and `lower`: its drag, its keys and its double-click. */
  const separatorFor = (upper: PanelSectionEntry, lower: PanelSectionEntry): SeparatorHandlers => ({
    label: `Resize ${upper.title} and ${lower.title}`,
    // The upper section's share of the two, in percent, for a screen reader.
    share: Math.round((100 * sectionWeight(state, upper.id, upper.size)) / (sectionWeight(state, upper.id, upper.size) + sectionWeight(state, lower.id, lower.size))),
    onPointerDown: (e) => {
      if (e.button !== 0) return;
      const u = sideOf(upper);
      const l = sideOf(lower);
      if (!u || !l) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      rowDrag.current = { y: e.clientY, upper: u, lower: l };
    },
    onPointerMove: (e) => {
      const d = rowDrag.current;
      if (!d) return;
      // A drag ends with its button or its capture (a separator that went away mid-drag, a tab switched by key, takes its capture with it):
      // a hover after that resizes nothing.
      if ((e.buttons & 1) === 0 || !e.currentTarget.hasPointerCapture(e.pointerId)) {
        rowDrag.current = null;
        return;
      }
      onChange(moveSeparator(latest.current, d.upper, d.lower, e.clientY - d.y));
    },
    onPointerEnd: (e) => {
      if (!rowDrag.current) return;
      rowDrag.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    },
    onKeyDown: (e) => {
      const dy = e.key === 'ArrowUp' ? -KEY_STEP_PX : e.key === 'ArrowDown' ? KEY_STEP_PX : null;
      const u = sideOf(upper);
      const l = sideOf(lower);
      if (dy === null || !u || !l) return;
      e.preventDefault();
      onChange(moveSeparator(latest.current, u, l, dy));
    },
    onDoubleClick: () => onChange(resetSizes(latest.current, [upper.id, lower.id])),
  });
  // The sections that share the height, in order: a separator sits between each and the next.
  const sharing = sections.filter((e) => isSectionOpen(state, e.id) && e.size > 0);
  const below = (e: PanelSectionEntry): PanelSectionEntry | undefined => {
    const i = sharing.indexOf(e);
    return i >= 0 ? sharing[i + 1] : undefined;
  };
  const collapsed = state.collapsed && !inWindow;
  return (
    <aside
      className={`${s.panel} ${collapsed ? s.collapsed : ''} ${inWindow ? s.window : ''}`}
      style={collapsed || inWindow ? undefined : { width: state.width }}
      aria-label="Side panel"
      data-testid="side-panel"
      data-collapsed={collapsed ? '' : undefined}
    >
      {collapsed || inWindow ? null : (
        <div
          className={s.handle}
          role="separator"
          aria-orientation="vertical"
          aria-label="Side panel width"
          aria-valuemin={MIN_PANEL_WIDTH}
          aria-valuemax={MAX_PANEL_WIDTH}
          aria-valuenow={state.width}
          tabIndex={0}
          data-testid="side-panel-handle"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onKeyDown={onHandleKey}
        />
      )}
      <div className={s.top}>
        {inWindow ? (
          <Button small title="Put the side panel back in the main window" data-testid="side-panel-dock" onClick={onDock}>
            <Icon icon={IconArrowBarToLeft} size={14} />
            Dock
          </Button>
        ) : (
          <Button
            variant="icon"
            small
            aria-label={collapsed ? 'Expand side panel' : 'Collapse side panel'}
            aria-expanded={!collapsed}
            aria-controls={sectionsId}
            title={collapsed ? 'Expand the side panel' : 'Collapse the side panel'}
            data-testid="side-panel-toggle"
            onClick={() => onChange(toggleCollapsed(latest.current))}
          >
            <Icon icon={collapsed ? IconChevronLeft : IconChevronRight} size={16} />
          </Button>
        )}
        {onPopOut !== undefined && !collapsed ? (
          <Button variant="icon" small aria-label="Pop out side panel" title="Pop the side panel out into a window of its own" data-testid="side-panel-popout" onClick={onPopOut}>
            <Icon icon={IconExternalLink} size={16} />
          </Button>
        ) : null}
      </div>
      {collapsed ? (
        <div className={s.strip}>
          {sections.map((e) => (
            <button key={sectionKey(e)} type="button" className={s.stripTitle} title={`Open the side panel at ${e.title}`} data-section-id={e.id} onClick={() => onChange(toggleCollapsed(latest.current))}>
              {e.title}
            </button>
          ))}
        </div>
      ) : (
        <div id={sectionsId} className={s.sections}>
          {sections.map((e) => {
            const next = below(e);
            return (
              <Section
                key={sectionKey(e)}
                sectionKeyOf={sectionKey(e)}
                tabId={e.tabId}
                id={e.id}
                title={e.title}
                size={e.size > 0 ? sectionWeight(state, e.id, e.size) : 0}
                open={isSectionOpen(state, e.id)}
                registry={registry}
                onToggle={() => onChange(toggleSection(latest.current, e.id))}
                setEl={setSectionEl}
                separator={next ? separatorFor(e, next) : undefined}
              />
            );
          })}
        </div>
      )}
    </aside>
  );
}

/** A separator's handlers, made by the panel for the section above it. */
interface SeparatorHandlers {
  label: string;
  share: number;
  onPointerDown(e: PointerEvent<HTMLDivElement>): void;
  onPointerMove(e: PointerEvent<HTMLDivElement>): void;
  onPointerEnd(e: PointerEvent<HTMLDivElement>): void;
  onKeyDown(e: KeyboardEvent<HTMLDivElement>): void;
  onDoubleClick(): void;
}

interface SectionProps {
  sectionKeyOf: string;
  tabId: string;
  id: string;
  title: string;
  /** Its weight while open (its own default, or the owner's); 0 takes its content's height. */
  size: number;
  open: boolean;
  registry: PanelRegistry<HTMLElement>;
  onToggle(): void;
  setEl(key: string, el: HTMLElement | null): void;
  /** The separator at its bottom edge, to the next section that shares the height; none for the last. */
  separator?: SeparatorHandlers;
}

function Section({ sectionKeyOf, tabId, id, title, size, open, registry, onToggle, setEl, separator }: SectionProps) {
  const headId = useId();
  const bodyId = useId();
  // One ref callback per section: a new one each render would make React detach and re-attach the slot every render, each a bump of the
  // registry and so another render, without end.
  const slotRef = useCallback((el: HTMLDivElement | null) => registry.setSlot(tabId, id, el), [registry, tabId, id]);
  const sectionRef = useCallback((el: HTMLElement | null) => setEl(sectionKeyOf, el), [setEl, sectionKeyOf]);
  return (
    <section
      ref={sectionRef}
      className={`${s.section} ${open ? s.open : s.folded}`}
      style={open ? { flex: size > 0 ? `${size} 1 0` : '0 0 auto' } : undefined}
      role="region"
      aria-labelledby={headId}
      data-section-id={id}
    >
      <h2 className={s.header}>
        <button type="button" id={headId} className={s.fold} aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
          <span className={`${s.chevron} ${open ? '' : s.chevronFolded}`}>
            <Icon icon={IconChevronDown} size={14} />
          </span>
          {title}
        </button>
      </h2>
      <div id={bodyId} className={s.body} hidden={!open} ref={slotRef} />
      {separator ? (
        <div
          className={s.rowHandle}
          role="separator"
          aria-orientation="horizontal"
          aria-label={separator.label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={separator.share}
          title="Drag to resize; double-click to put both back"
          tabIndex={0}
          data-testid={`side-panel-separator-${id}`}
          onPointerDown={separator.onPointerDown}
          onPointerMove={separator.onPointerMove}
          onPointerUp={separator.onPointerEnd}
          onPointerCancel={separator.onPointerEnd}
          onLostPointerCapture={separator.onPointerEnd}
          onKeyDown={separator.onKeyDown}
          onDoubleClick={separator.onDoubleClick}
        />
      ) : null}
    </section>
  );
}
