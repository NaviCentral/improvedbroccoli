/**
 * A perp's marks and index as lines on its chart (decision 58, 185a; the parity phase's slice 2, step 7): the settlement mark, the
 * liquidation mark and the index, each a horizontal line at its current value from the market's read (every 5 s with the tab in
 * view), each with its switch. Kalshi serves none of them as a history, only as they are now, so the lines are where they are now.
 *
 * The switches are one choice for every perp chart (as the Bid/Ask chip's is: `chart-quotes.ts`), off to start, remembered across
 * restarts in the browser's storage: every read and write guarded, so a window with storage blocked still works, with all off.
 */
import type { PerpView } from '@improvedbroccoli/protocol';
import { useSyncExternalStore } from 'react';
import { underlyingPrice, type PerpPriceSpec } from './perp-price';

export type MarkKind = 'mark' | 'liquidation' | 'index';

/** The lines in their order, each with its chip's words and its line's title on the price axis. */
export const MARK_KINDS: readonly { kind: MarkKind; chip: string; title: string; name: string }[] = [
  { kind: 'mark', chip: 'Mark', title: 'Mark', name: 'Settlement mark' },
  { kind: 'liquidation', chip: 'Liq.', title: 'Liq. mark', name: 'Liquidation mark' },
  { kind: 'index', chip: 'Index', title: 'Index', name: 'Index' },
];

export const MARKS_KEY = 'improvedbroccoli.chart.marks';

export type MarksShown = Readonly<Record<MarkKind, boolean>>;
const NONE: MarksShown = { mark: false, liquidation: false, index: false };

let current: MarksShown | undefined;
const listeners = new Set<() => void>();

/** The switches: those stored as on (a list of kinds), the others off; all off when nothing usable is stored. */
export function getMarksShown(): MarksShown {
  if (current === undefined) {
    try {
      const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(MARKS_KEY) ?? '[]');
      const on = Array.isArray(stored) ? stored : [];
      current = { mark: on.includes('mark'), liquidation: on.includes('liquidation'), index: on.includes('index') };
    } catch {
      current = NONE;
    }
  }
  return current;
}

export function setMarkShown(kind: MarkKind, shown: boolean): void {
  current = { ...getMarksShown(), [kind]: shown };
  try {
    globalThis.localStorage?.setItem(MARKS_KEY, JSON.stringify(MARK_KINDS.map((k) => k.kind).filter((k) => current![k])));
  } catch {
    // not remembered: the choice still holds until the window closes
  }
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const useMarksShown = (): MarksShown => useSyncExternalStore(subscribe, getMarksShown);

/** A line to draw: its kind, its price in the underlying's terms (the chart's), its title on the axis, and its words for a screen reader. */
export interface MarkLine {
  kind: MarkKind;
  price: number;
  title: string;
  words: string;
}

/** The lines switched on that the market has a value for, in the underlying's terms (`underlyingPrice`), in MARK_KINDS' order. */
export function perpMarkLines(view: PerpView | null, spec: PerpPriceSpec | null, shown: MarksShown, format: (price: number) => string): MarkLine[] {
  if (view === null || spec === null) return [];
  const raw: Record<MarkKind, number | null | undefined> = { mark: view.settlementMark?.price, liquidation: view.liquidationMark?.price, index: view.referencePrice?.price };
  return MARK_KINDS.flatMap(({ kind, title, name }) => {
    const price = shown[kind] ? underlyingPrice(raw[kind], spec) : null;
    return price === null ? [] : [{ kind, price, title, words: `${name} ${format(price)}` }];
  });
}
