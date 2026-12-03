/**
 * The side panel's state (decision 54; docs/plan.md, "The chart-first window, in detail"), as a pure model: whether the panel is folded to
 * its strip, its width in pixels (clamped to the panel's bounds), and the sections folded shut, by id. No React, no I/O: the page keeps a
 * `SidePanelState` in its workspace state and saves `toSaved`, which is absent for the defaults, so a file from before the panel reads the
 * same. `fromSaved` is lenient: a field that isn't usable is its default, never a refused state. The folds are keyed by section id across
 * tabs, not per tab: folding Book on a perp tab folds it on the event tabs too (the window's choice, not each tab's).
 *
 * The sections' sizes (the chart-first window's step 6, the owner's ask of 2026-12-03): a section's share of the panel's height is a flex
 * weight, its own default (`size`: Outcomes 3, an event's Book 2, a perp's Book 3, ...) times the multiplier the owner set by dragging the
 * separator below it or above it (`moveSeparator`, which moves height between the two open sections either side and keeps their total
 * weight), 1 until then. The multipliers are kept by section id across tabs, as the folds are, so a drag means "this much bigger than its
 * usual" on every tab, whatever its default there. A window resize keeps the proportions, and a section never dragged keeps its default.
 * `resetSizes` gives the two back their defaults.
 */
import {
  MAX_SIDE_PANEL_CLOSED,
  SIDE_PANEL_DEFAULT_WIDTH,
  SIDE_PANEL_MAX_WEIGHT,
  SIDE_PANEL_MAX_WIDTH,
  SIDE_PANEL_MIN_WEIGHT,
  SIDE_PANEL_MIN_WIDTH,
  SIDE_PANEL_SECTION_ID,
  type WorkspacePanel,
} from '@improvedbroccoli/protocol';

export interface SidePanelState {
  /** The panel folded to a thin strip; its sections are not shown. */
  collapsed: boolean;
  /** Pixels, MIN_PANEL_WIDTH to MAX_PANEL_WIDTH. */
  width: number;
  /** The ids of the sections folded shut, in the order they were folded. */
  closed: string[];
  /** The sections' weights the owner dragged, by id (a section not here has its own default). */
  sizes: Readonly<Record<string, number>>;
}

export const MIN_PANEL_WIDTH = SIDE_PANEL_MIN_WIDTH;
export const MAX_PANEL_WIDTH = SIDE_PANEL_MAX_WIDTH;
export const DEFAULT_PANEL_WIDTH = SIDE_PANEL_DEFAULT_WIDTH;

export const defaultPanel = (): SidePanelState => ({ collapsed: false, width: DEFAULT_PANEL_WIDTH, closed: [], sizes: {} });

/** The least height a section keeps when a separator is dragged: its heading and a line or two. */
export const MIN_SECTION_PX = 56;

/** The multiplier the owner set for a section, or undefined (its own, never one an object inherits: an id is any word). */
const multiplierOf = (p: SidePanelState, id: string): number | undefined => (Object.hasOwn(p.sizes, id) ? p.sizes[id] : undefined);

/** A section's share of the panel's height while open: its own default (`size`) times the owner's multiplier, 1 when never dragged. */
export const sectionWeight = (p: SidePanelState, id: string, size: number): number => size * (multiplierOf(p, id) ?? 1);

/** One side of a separator: the open section's id, its own default size, its weight now and its height on screen in pixels. */
export interface SeparatorSide {
  id: string;
  size: number;
  weight: number;
  px: number;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * The separator between the open sections `upper` and `lower` moved by `dy` pixels (down is positive): height goes from one to the other,
 * neither falling under MIN_SECTION_PX nor its multiplier under SIDE_PANEL_MIN_WEIGHT, and their multipliers are set so they keep the
 * total weight they had (so no other section moves). The same state when nothing can move (the two together are too short, or a height
 * or a size isn't a number).
 */
export function moveSeparator(p: SidePanelState, upper: SeparatorSide, lower: SeparatorSide, dy: number): SidePanelState {
  const total = upper.px + lower.px;
  const weights = upper.weight + lower.weight;
  if (!Number.isFinite(dy) || !Number.isFinite(total) || !(upper.size > 0) || !(lower.size > 0) || !(weights > 0)) return p;
  // The upper's height may run between these: each keeps its least height and its least multiplier.
  const least = Math.max(MIN_SECTION_PX, (SIDE_PANEL_MIN_WEIGHT * upper.size * total) / weights);
  const most = Math.min(total - MIN_SECTION_PX, total - (SIDE_PANEL_MIN_WEIGHT * lower.size * total) / weights);
  if (least > most) return p;
  const up = Math.min(most, Math.max(least, upper.px + dy));
  const wUp = (weights * up) / total;
  const mUp = Math.min(SIDE_PANEL_MAX_WEIGHT, round3(wUp / upper.size));
  const mLo = Math.min(SIDE_PANEL_MAX_WEIGHT, round3((weights - wUp) / lower.size));
  if (multiplierOf(p, upper.id) === mUp && multiplierOf(p, lower.id) === mLo) return p;
  return { ...p, sizes: { ...p.sizes, [upper.id]: mUp, [lower.id]: mLo } };
}

/** The two sections back at their own defaults (a double-click on the separator between them). */
export function resetSizes(p: SidePanelState, ids: readonly string[]): SidePanelState {
  if (!ids.some((id) => multiplierOf(p, id) !== undefined)) return p;
  const sizes = { ...p.sizes };
  for (const id of ids) delete sizes[id];
  return { ...p, sizes };
}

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
 * only those that fit the id rule (each once, at most MAX_SIDE_PANEL_CLOSED), the sizes only those whose id fits the rule and whose weight is
 * a finite number in bounds (at most MAX_SIDE_PANEL_CLOSED). Anything else, the whole value included, is the default.
 */
export function fromSaved(saved: unknown): SidePanelState {
  const p = defaultPanel();
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return p;
  const v = saved as Record<string, unknown>;
  const withWidth = typeof v.width === 'number' ? setWidth(p, v.width) : p;
  const closed = Array.isArray(v.closed) ? [...new Set(v.closed.filter((id): id is string => typeof id === 'string' && SIDE_PANEL_SECTION_ID.test(id)))].slice(0, MAX_SIDE_PANEL_CLOSED) : [];
  const sizes =
    typeof v.sizes === 'object' && v.sizes !== null && !Array.isArray(v.sizes)
      ? Object.fromEntries(
          Object.entries(v.sizes as Record<string, unknown>)
            .filter((e): e is [string, number] => SIDE_PANEL_SECTION_ID.test(e[0]) && typeof e[1] === 'number' && Number.isFinite(e[1]) && e[1] >= SIDE_PANEL_MIN_WEIGHT && e[1] <= SIDE_PANEL_MAX_WEIGHT)
            .slice(0, MAX_SIDE_PANEL_CLOSED),
        )
      : {};
  return { collapsed: v.collapsed === true, width: withWidth.width, closed, sizes };
}

/** The saved shape: each field absent for its default, and undefined when every field is (the workspace then has no `panel`). */
export function toSaved(p: SidePanelState): WorkspacePanel | undefined {
  const out: WorkspacePanel = {
    ...(p.collapsed ? { collapsed: true } : {}),
    ...(p.width !== DEFAULT_PANEL_WIDTH ? { width: p.width } : {}),
    ...(p.closed.length > 0 ? { closed: [...p.closed] } : {}),
    ...(Object.keys(p.sizes).length > 0 ? { sizes: { ...p.sizes } } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}
