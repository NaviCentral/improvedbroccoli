/**
 * The side panel's state (decision 54; docs/plan.md, "The chart-first window, in detail"), as a pure model: whether the panel is folded to
 * its strip, its width in pixels (clamped to the panel's bounds), and the sections folded shut, by id. No React, no I/O: the page keeps a
 * `SidePanelState` in its workspace state and saves `toSaved`, which is absent for the defaults, so a file from before the panel reads the
 * same. `fromSaved` is lenient: a field that isn't usable is its default, never a refused state. The folds are keyed by section id across
 * tabs, not per tab: folding Book on a perp tab folds it on the event tabs too (the window's choice, not each tab's).
 */
import { MAX_SIDE_PANEL_CLOSED, SIDE_PANEL_DEFAULT_WIDTH, SIDE_PANEL_MAX_WIDTH, SIDE_PANEL_MIN_WIDTH, SIDE_PANEL_SECTION_ID, type WorkspacePanel } from '@improvedbroccoli/protocol';

export interface SidePanelState {
  /** The panel folded to a thin strip; its sections are not shown. */
  collapsed: boolean;
  /** Pixels, MIN_PANEL_WIDTH to MAX_PANEL_WIDTH. */
  width: number;
  /** The ids of the sections folded shut, in the order they were folded. */
  closed: string[];
}

export const MIN_PANEL_WIDTH = SIDE_PANEL_MIN_WIDTH;
export const MAX_PANEL_WIDTH = SIDE_PANEL_MAX_WIDTH;
export const DEFAULT_PANEL_WIDTH = SIDE_PANEL_DEFAULT_WIDTH;

export const defaultPanel = (): SidePanelState => ({ collapsed: false, width: DEFAULT_PANEL_WIDTH, closed: [] });

export const toggleCollapsed = (p: SidePanelState): SidePanelState => ({ ...p, collapsed: !p.collapsed });

/** The width within the panel's bounds, whole pixels; a width that isn't a number keeps the one it has. */
export function setWidth(p: SidePanelState, width: number): SidePanelState {
  if (!Number.isFinite(width)) return p;
  const w = Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, Math.round(width)));
  return w === p.width ? p : { ...p, width: w };
}

export const isSectionOpen = (p: SidePanelState, id: string): boolean => !p.closed.includes(id);

/** Folds the section shut, or unfolds it. */
export function toggleSection(p: SidePanelState, id: string): SidePanelState {
  return isSectionOpen(p, id) ? { ...p, closed: [...p.closed, id] } : { ...p, closed: p.closed.filter((x) => x !== id) };
}

/**
 * The state a saved workspace's `panel` describes: `collapsed` only when `true`, a width only when a finite number (clamped), the closed ids
 * only those that fit the id rule (each once, at most MAX_SIDE_PANEL_CLOSED). Anything else, the whole value included, is the default.
 */
export function fromSaved(saved: unknown): SidePanelState {
  const p = defaultPanel();
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return p;
  const v = saved as Record<string, unknown>;
  const withWidth = typeof v.width === 'number' ? setWidth(p, v.width) : p;
  const closed = Array.isArray(v.closed) ? [...new Set(v.closed.filter((id): id is string => typeof id === 'string' && SIDE_PANEL_SECTION_ID.test(id)))].slice(0, MAX_SIDE_PANEL_CLOSED) : [];
  return { collapsed: v.collapsed === true, width: withWidth.width, closed };
}

/** The saved shape: each field absent for its default, and undefined when every field is (the workspace then has no `panel`). */
export function toSaved(p: SidePanelState): WorkspacePanel | undefined {
  const out: WorkspacePanel = {
    ...(p.collapsed ? { collapsed: true } : {}),
    ...(p.width !== DEFAULT_PANEL_WIDTH ? { width: p.width } : {}),
    ...(p.closed.length > 0 ? { closed: [...p.closed] } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}
