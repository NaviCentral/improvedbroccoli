/**
 * Which instruments have an alert that can still fire (decision 57, 178a: alerts run in the page on every open tab showing the
 * instrument), so a hidden tab keeps reading its bars for them, as it does with a detector on Auto (169a). Each chart's drawings hook
 * holds the watch while its instrument has one (`holdAlertWatch`, let go when it hasn't, or the chart shows another); an instrument is
 * watched while any chart holds it, counted, since two tabs can show one instrument (decision 60, 198a). A small store, keyed by the
 * instrument's ticker; its tab and its chart read it.
 */
import { useSyncExternalStore } from 'react';

const holds = new Map<string, number>();
const listeners = new Set<() => void>();

const tell = () => {
  for (const l of listeners) l();
};

/** Whether the instrument has an alert that can still fire, on some chart showing it. */
export const alertWatched = (ticker: string | null): boolean => ticker !== null && (holds.get(ticker) ?? 0) > 0;

/** Holds the instrument watched; returns the letting go (once). */
export function holdAlertWatch(ticker: string): () => void {
  const was = alertWatched(ticker);
  holds.set(ticker, (holds.get(ticker) ?? 0) + 1);
  if (!was) tell();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const n = (holds.get(ticker) ?? 1) - 1;
    if (n > 0) holds.set(ticker, n);
    else {
      holds.delete(ticker);
      tell();
    }
  };
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const useAlertWatched = (ticker: string | null): boolean => useSyncExternalStore(subscribe, () => alertWatched(ticker));
