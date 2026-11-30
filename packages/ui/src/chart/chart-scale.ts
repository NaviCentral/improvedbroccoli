/**
 * The candle charts' price axis choice, one for every chart (not per tab): "fit" shows the visible bars' own range, "0–100%" the whole
 * probability scale. It is remembered across restarts in the browser's storage (every read and write guarded: a window with storage
 * blocked still works, on fit) and shared by the charts open at once through a small store.
 */
import { useSyncExternalStore } from 'react';

export type ScaleMode = 'fit' | 'full';

const KEY = 'improvedbroccoli.chart.scale';

let current: ScaleMode | undefined;
const listeners = new Set<() => void>();

/** The choice: what was stored (only 'full' is read back), otherwise fit. */
export function getScaleMode(): ScaleMode {
  if (current === undefined) {
    try {
      current = globalThis.localStorage?.getItem(KEY) === 'full' ? 'full' : 'fit';
    } catch {
      current = 'fit';
    }
  }
  return current;
}

export function setScaleMode(mode: ScaleMode): void {
  current = mode;
  try {
    globalThis.localStorage?.setItem(KEY, mode);
  } catch {
    // not remembered: the choice still holds until the window closes
  }
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const useScaleMode = (): ScaleMode => useSyncExternalStore(subscribe, getScaleMode);
