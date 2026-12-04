/**
 * The drawing tools' two switches, one for every chart (not per tab, as TradingView's are a layout's): the magnet, which puts an anchor
 * on its bar's open, high, low or close, and the drawings hidden. Each is remembered across restarts in the browser's storage (every
 * read and write guarded: a window with storage blocked still works, both off) and shared by the charts open at once through a small
 * store, as the price axis's choice is (`chart/chart-scale.ts`).
 */
import { useSyncExternalStore } from 'react';

export interface DrawingPrefs {
  magnet: boolean;
  hidden: boolean;
}

const KEYS: Readonly<Record<keyof DrawingPrefs, string>> = { magnet: 'improvedbroccoli.drawing.magnet', hidden: 'improvedbroccoli.drawing.hidden' };

let current: DrawingPrefs | undefined;
const listeners = new Set<() => void>();

const read = (key: string): boolean => {
  try {
    return globalThis.localStorage?.getItem(key) === 'on';
  } catch {
    return false;
  }
};

/** The switches: as stored ('on' only is read back as on), otherwise off. */
export function getDrawingPrefs(): DrawingPrefs {
  current ??= { magnet: read(KEYS.magnet), hidden: read(KEYS.hidden) };
  return current;
}

export function setDrawingPref(name: keyof DrawingPrefs, on: boolean): void {
  current = { ...getDrawingPrefs(), [name]: on };
  try {
    globalThis.localStorage?.setItem(KEYS[name], on ? 'on' : 'off');
  } catch {
    // not remembered: the switch still holds until the window closes
  }
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const useDrawingPrefs = (): DrawingPrefs => useSyncExternalStore(subscribe, getDrawingPrefs);
