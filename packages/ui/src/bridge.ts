import type { ImprovedbroccoliBridge } from '@improvedbroccoli/protocol';

/** What the page asks of an alert (docs/screen.md, rule 8): 'interrupt' plays the system sound and flashes the taskbar; 'quiet' does nothing. */
export type AlertKind = 'interrupt' | 'quiet';

/** The window's zoom factor (the preload's webFrame): read it, set it. Display only. */
export interface PageZoom {
  get: () => number;
  set: (factor: number) => void;
}

/** The bridge the preload exposes: protocol's, plus the alert call and the zoom (absent in an older preload). */
export type PageBridge = ImprovedbroccoliBridge & { alert?: (kind: AlertKind) => void; zoom?: PageZoom };

/**
 * The preload's bridge, or null when there is none or it can't be trusted. The preload fails closed when it can't tell the
 * environment, and then exposes nothing; a bridge whose environment is not exactly production is treated the same, so the
 * page never shows a marker it can't vouch for.
 */
export function readBridge(win: { improvedbroccoli?: unknown }): PageBridge | null {
  const b = win.improvedbroccoli as Partial<PageBridge> | undefined | null;
  if (!b || typeof b !== 'object') return null;
  const core = b.core;
  if (!core || typeof core !== 'object') return null;
  if (core.environment !== 'production') return null;
  if (typeof core.state !== 'function' || typeof core.onState !== 'function') return null;
  return b as PageBridge;
}

/** Asks main for an alert; with no bridge, or a preload without the call, nothing happens (never a throw). */
export function sendAlert(win: { improvedbroccoli?: unknown }, kind: AlertKind): void {
  try {
    const bridge = readBridge(win);
    if (typeof bridge?.alert === 'function') bridge.alert(kind);
  } catch {
    // an alert is a courtesy: a bridge that throws must not break the page
  }
}

/** The window's zoom, or null when the bridge has none (an older preload) or it can't be used. */
export function readZoom(win: { improvedbroccoli?: unknown }): PageZoom | null {
  const z = readBridge(win)?.zoom;
  return z && typeof z.get === 'function' && typeof z.set === 'function' ? z : null;
}

/**
 * The side panel's pop-out calls (decision 54), or null when the bridge has none (an older preload, or a test's page without them) or they
 * can't be used: the page then has no pop-out and is the main window.
 */
export function readPanel(win: { improvedbroccoli?: unknown }): NonNullable<PageBridge['panel']> | null {
  const p = readBridge(win)?.panel;
  if (!p || (p.window !== 'main' && p.window !== 'panel')) return null;
  return typeof p.open === 'function' && typeof p.close === 'function' && typeof p.state === 'function' && typeof p.onState === 'function' ? p : null;
}

/** Which window this page is in: the pop-out only when the bridge says so; the main window otherwise. */
export function windowKind(win: { improvedbroccoli?: unknown }): 'main' | 'panel' {
  return readPanel(win)?.window === 'panel' ? 'panel' : 'main';
}
