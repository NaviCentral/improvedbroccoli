/**
 * Whether the candle charts draw the bid and ask lines: the toolbar's Bid/Ask chip, one choice for every chart (the event charts and
 * the perp charts alike, not per tab), on by default. It is remembered across restarts in the browser's storage as the price axis's
 * choice is (`chart-scale.ts`): every read and write guarded, so a window with storage blocked still works, with the lines on; only
 * 'off' is read back as off, so a stored value that is anything else reads as on.
 */
import { useSyncExternalStore } from 'react';

export const QUOTES_KEY = 'improvedbroccoli.chart.quotes';

let current: boolean | undefined;
const listeners = new Set<() => void>();

/** The choice: off only when 'off' was stored, otherwise on. */
export function getQuotesShown(): boolean {
  if (current === undefined) {
    try {
      current = globalThis.localStorage?.getItem(QUOTES_KEY) !== 'off';
    } catch {
      current = true;
    }
  }
  return current;
}

export function setQuotesShown(shown: boolean): void {
  current = shown;
  try {
    globalThis.localStorage?.setItem(QUOTES_KEY, shown ? 'on' : 'off');
  } catch {
    // not remembered: the choice still holds until the window closes
  }
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const useQuotesShown = (): boolean => useSyncExternalStore(subscribe, getQuotesShown);
