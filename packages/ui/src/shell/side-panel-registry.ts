/**
 * The side panel's registry (decision 54): which sections each tab has put in the panel, in the order they registered, and the panel's slot
 * element for each, once the panel has drawn it. A tab's `PanelSection` registers on mount and unregisters on unmount; the panel draws the
 * active tab's sections and reports each body's element; the section's content is then portalled into it (side-panel.tsx). A plain store
 * with a version and listeners, so React reads it through `useSyncExternalStore`; no React in here.
 *
 * The page's own sections (the Account, the Favorites, the Detections) belong to no tab: they register under `SHARED_SCOPE` and are shown
 * on every tab, after the tab's own, in the order they registered. One may name a tab it is not shown on (`except`: the Account section on
 * the Account tab, which is the account); it stays registered there, keeping its place, and the panel just doesn't draw it.
 */
export interface PanelSectionEntry {
  /** The tab whose section it is, or `SHARED_SCOPE` for one of the page's own. */
  tabId: string;
  id: string;
  title: string;
  /** A shared section's tab where it is not shown; null when it is shown on every tab (and always for a tab's own section). */
  except: string | null;
  /** Its share of the panel's height while open, against the other open sections' (a flex weight); 0 takes its content's height. */
  size: number;
}

/** The scope of the sections that belong to no tab (no tab has this id: the workspace's are "account" and "t<n>"). */
export const SHARED_SCOPE = '\u0000shared';

const keyOf = (tabId: string, id: string): string => `${tabId}\u0000${id}`;

export class PanelRegistry<Slot = Element> {
  private entries: PanelSectionEntry[] = [];
  private readonly slots = new Map<string, Slot>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  /**
   * The section is in the panel while its tab is active (a shared one, on every tab but `except`); one registered again (its title or its
   * `except` changed) keeps its place. `except` counts only for a shared section.
   */
  register(tabId: string, id: string, title: string, except: string | null = null, size = 1): void {
    const ex = tabId === SHARED_SCOPE ? except : null;
    const i = this.entries.findIndex((e) => e.tabId === tabId && e.id === id);
    if (i >= 0) {
      const e = this.entries[i]!;
      if (e.title === title && e.except === ex && e.size === size) return;
      this.entries = this.entries.map((x, j) => (j === i ? { ...x, title, except: ex, size } : x));
    } else this.entries = [...this.entries, { tabId, id, title, except: ex, size }];
    this.bump();
  }

  unregister(tabId: string, id: string): void {
    if (!this.entries.some((e) => e.tabId === tabId && e.id === id)) return;
    this.entries = this.entries.filter((e) => !(e.tabId === tabId && e.id === id));
    this.slots.delete(keyOf(tabId, id));
    this.bump();
  }

  /** The panel's body element for the section (null: the panel took it down). */
  setSlot(tabId: string, id: string, el: Slot | null): void {
    const key = keyOf(tabId, id);
    if ((this.slots.get(key) ?? null) === el) return;
    if (el === null) this.slots.delete(key);
    else this.slots.set(key, el);
    this.bump();
  }

  slotOf(tabId: string, id: string): Slot | null {
    return this.slots.get(keyOf(tabId, id)) ?? null;
  }

  /** What the panel shows on the tab: its own sections in the order they registered, then the shared ones it isn't excepted from, likewise. */
  sectionsOf(tabId: string): PanelSectionEntry[] {
    const own = tabId === SHARED_SCOPE ? [] : this.entries.filter((e) => e.tabId === tabId);
    return [...own, ...this.entries.filter((e) => e.tabId === SHARED_SCOPE && e.except !== tabId)];
  }

  /** Bound, so `useSyncExternalStore` is handed the same function each render and keeps one subscription. */
  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /** Changes whenever anything above does: the snapshot `useSyncExternalStore` compares. Bound, as `subscribe` is. */
  readonly snapshot = (): number => this.version;

  private bump(): void {
    this.version += 1;
    for (const fn of [...this.listeners]) fn();
  }
}
