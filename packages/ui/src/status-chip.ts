import { useState, type CSSProperties } from 'react';

/** A status marker's colours: its fill, its text and its edge. */
export interface ChipColors {
  background: string;
  color: string;
  border: string;
}

/**
 * A status marker as a chip in the status line at the bottom of the window (docs/stopping.md, "The status markers"; Kenning's decision 50): one
 * line high and coloured by its tone, so the markers take a thin row instead of a band each. `strong` is for the marker that must stand
 * out most (production orders on).
 */
export function chipStyle(c: ChipColors, strong = false): CSSProperties {
  return {
    background: c.background,
    color: c.color,
    border: `1px solid ${c.border}`,
    borderRadius: 3,
    padding: '1px 8px',
    fontSize: 12,
    lineHeight: '18px',
    fontWeight: strong ? 800 : 700,
    letterSpacing: 1,
    whiteSpace: 'nowrap',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
  };
}

/**
 * The status line: one thin row at the bottom of the window. The live feed's status comes first, at the far left; the other markers follow
 * it, left-justified; the KILL SWITCH button and its notes stay at the far right (their group takes `order: 99` and `marginLeft: auto`),
 * so the button never moves. A line too full for the window wraps rather than hide a marker. It comes first in the page's order, so the
 * KILL SWITCH is an early tab stop and a reader hears the markers first, and `order: 2` draws it below the page (`order: 1`).
 */
export const STATUS_LINE: CSSProperties = {
  order: 2,
  flex: 'none',
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 6,
  padding: '3px 6px',
  background: '#161616',
  borderTop: '1px solid #3a3a3a',
  zIndex: 10,
};

/** The KILL SWITCH group's place: last in the line, pushed to the far right. */
export const FAR_RIGHT: CSSProperties = { order: 99, marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 };

/** A small button inside a chip (Re-arm…). */
export const CHIP_BUTTON: CSSProperties = { padding: '0 8px', fontSize: 11, lineHeight: '16px', letterSpacing: 0 };

/**
 * A chip that is a button (Kenning's decision 55: the lock, production orders and caps chips set what they show): the chip's look with a pointer,
 * the page's font, and dimmed while it can't act.
 */
export function chipButtonStyle(c: ChipColors, strong = false, disabled = false): CSSProperties {
  return { ...chipStyle(c, strong), fontFamily: 'inherit', cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.65 : 1 };
}

/** A chip button's label: its state, then what a click does (nothing is said when it can't act). */
export function chipLabel(state: string, action: string | null): string {
  return action === null ? state : `${state}. Click to ${action}.`;
}

/** The short note beside a chip button when its request wasn't done. */
export const CHIP_NOTE: CSSProperties = { fontSize: 12, color: '#ffb0b0' };

/** Runs a bridge call so that a throw or a rejection is a null answer, like main not taking the request. */
export async function settled<T>(f: () => Promise<T>): Promise<T | null> {
  try {
    return await f();
  } catch {
    return null;
  }
}

/**
 * A note belongs to the state it was made in: `key` names the state, and a note made under another key is not shown. Returns the note to show
 * ('' for none) and the setter ('' clears it; `forKey` names the state the note is for, when it is not the one now).
 */
export function useChipNote(key: string): [string, (text: string, forKey?: string) => void] {
  const [note, setNote] = useState<{ text: string; key: string } | null>(null);
  return [note !== null && note.key === key ? note.text : '', (text, forKey = key) => setNote(text === '' ? null : { text, key: forKey })];
}
