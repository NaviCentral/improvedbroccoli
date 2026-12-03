/**
 * The page's announced hits (decision 55, 173a; docs/plan.md, "The detection phase, in detail", step 3): each chart announces its tab's new
 * hits here as their bars close (automatic mode, on every open tab: 169a), and the side panel's Detections section lists them, newest
 * first, a click going to the hit's bar on its tab's chart. A plain store with listeners, read through `useSyncExternalStore`.
 *
 * - **What is kept:** the newest MAX_ANNOUNCED; a closed tab's go with it.
 * - **Going to a hit:** the section asks for a tab's bar (`requestGoTo`, with the market and interval it was found on); the page brings
 *   the tab forward, and its chart, once shown, takes the request (`takeGoTo`) and scrolls to the bar if it still shows that market and
 *   interval.
 * - **The pop-out** (decision 54) runs no chart: its store holds what the main window posts over the window link (`replaceAll`), and its
 *   clicks are asked of the main window.
 */
import type { Direction } from '@improvedbroccoli/detect';
import type { ChartInterval } from '@improvedbroccoli/protocol';
import { useSyncExternalStore } from 'react';

/** A hit announced on a tab. */
export interface Announced {
  /** 1, 2, 3 ... in the order announced. */
  id: number;
  tabId: string;
  /** The tab's instrument and interval, as the hit was found. */
  ticker: string;
  interval: ChartInterval;
  /** The pattern: its name, its chart label and its direction. */
  name: string;
  label: string;
  direction: Direction;
  /** The open time of the bar it marks (Unix seconds). */
  time: number;
  /** When it was announced (Unix milliseconds). */
  atMs: number;
}

/** The list keeps this many, newest first. */
export const MAX_ANNOUNCED = 100;

export interface DetectionsStore {
  announce(items: readonly Omit<Announced, 'id' | 'atMs'>[]): void;
  forgetTab(tabId: string): void;
  /** The pop-out's: the main window's list as it posted it. */
  replaceAll(list: readonly Announced[]): void;
  snapshot(): readonly Announced[];
  subscribe(listener: () => void): () => void;
  requestGoTo(hit: GoTo): void;
  /** The bar a tab's chart is asked to go to, once (null when none is asked). */
  takeGoTo(tabId: string): GoTo | null;
}

/** A hit to go to: its tab, the market and interval it was found on, and its bar. */
export type GoTo = Pick<Announced, 'tabId' | 'ticker' | 'interval' | 'time'>;

export function createDetectionsStore(now: () => number): DetectionsStore {
  let list: readonly Announced[] = [];
  let seq = 0;
  const goTo = new Map<string, GoTo>();
  const listeners = new Set<() => void>();
  const tell = (): void => {
    for (const l of [...listeners]) l();
  };
  return {
    announce(items) {
      if (items.length === 0) return;
      const at = now();
      const fresh = items.map((i) => ({ ...i, id: ++seq, atMs: at }));
      list = [...fresh.reverse(), ...list].slice(0, MAX_ANNOUNCED);
      tell();
    },
    forgetTab(tabId) {
      goTo.delete(tabId);
      if (!list.some((a) => a.tabId === tabId)) return;
      list = list.filter((a) => a.tabId !== tabId);
      tell();
    },
    replaceAll(next) {
      list = next.slice(0, MAX_ANNOUNCED);
      tell();
    },
    snapshot: () => list,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    requestGoTo(hit) {
      goTo.set(hit.tabId, { tabId: hit.tabId, ticker: hit.ticker, interval: hit.interval, time: hit.time });
      tell();
    },
    takeGoTo(tabId) {
      const g = goTo.get(tabId);
      if (g === undefined) return null;
      goTo.delete(tabId);
      return g;
    },
  };
}

export const detections: DetectionsStore = createDetectionsStore(() => Date.now());

/** The announced hits, newest first, for a component. */
export function useAnnounced(): readonly Announced[] {
  return useSyncExternalStore(detections.subscribe, detections.snapshot, detections.snapshot);
}
