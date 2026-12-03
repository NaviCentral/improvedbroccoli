/**
 * The side panel's registry (decision 54): which sections each tab has put in the panel, in the order they registered, and the panel's slot
 * element for each, once the panel has drawn it. A tab's `PanelSection` registers on mount and unregisters on unmount; the panel draws the
 * active tab's sections and reports each body's element; the section's content is then portalled into it (side-panel.tsx). A plain store
 * with a version and listeners, so React reads it through `useSyncExternalStore`; no React in here.
 */
export interface PanelSectionEntry {
  tabId: string;
  id: string;
  title: string;
}

const keyOf = (tabId: string, id: string): string => `${tabId}\u0000${id}`;

export class PanelRegistry<Slot = Element> {
  private entries: PanelSectionEntry[] = [];
  private readonly slots = new Map<string, Slot>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  /** The section is in the panel while its tab is active; one registered again (its title changed) keeps its place. */
  register(tabId: string, id: string, title: string): void {
    const i = this.entries.findIndex((e) => e.tabId === tabId && e.id === id);
    if (i >= 0) {
      if (this.entries[i]!.title === title) return;
      this.entries = this.entries.map((e, j) => (j === i ? { ...e, title } : e));
    } else this.entries = [...this.entries, { tabId, id, title }];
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

  /** The tab's sections in the order they registered. */
  sectionsOf(tabId: string): PanelSectionEntry[] {
    return this.entries.filter((e) => e.tabId === tabId);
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
