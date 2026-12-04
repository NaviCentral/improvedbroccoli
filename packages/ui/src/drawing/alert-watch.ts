/**
 * Which instruments have an alert that can still fire (decision 57, 178a: alerts run in the page on every open tab showing the
 * instrument), so a hidden tab keeps reading its bars for them, as it does with a detector on Auto (169a). The chart's drawings hook
 * says so once it has read an instrument's alerts, and again at each change; its tab and its chart read it. A small store, keyed by the
 * instrument's ticker: one tab shows an instrument.
 */
import { useSyncExternalStore } from 'react';

const watched = new Set<string>();
const listeners = new Set<() => void>();

/** Whether the instrument has an alert that can still fire. */
export const alertWatched = (ticker: string | null): boolean => ticker !== null && watched.has(ticker);

export function setAlertWatched(ticker: string, on: boolean): void {
  if (on === watched.has(ticker)) return;
  if (on) watched.add(ticker);
  else watched.delete(ticker);
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const useAlertWatched = (ticker: string | null): boolean => useSyncExternalStore(subscribe, () => alertWatched(ticker));
