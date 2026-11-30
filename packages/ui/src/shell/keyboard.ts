/**
 * The page's window keys (docs/screen.md, rule 11): Ctrl+L, Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+1 to 9, Ctrl+W, Ctrl+Shift+T and the zoom's Ctrl+= or +, Ctrl+- and Ctrl+0 (the zoom is the window's own; App.tsx acts on it). A pure map from
 * a key event to the move it asks for; nothing here places an order (Ctrl+Enter is the field's own, and it only changes a pick's mode).
 */
export type KeyAction =
  | { kind: 'focus-field' }
  | { kind: 'step'; dir: 1 | -1 }
  | { kind: 'go'; n: number }
  | { kind: 'close' }
  | { kind: 'reopen' }
  | { kind: 'zoom'; op: 'in' | 'out' | 'fit' };

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/** The move a key press asks for, or null when it is none of the page's keys (it then goes on as it would). */
export function keyAction(e: KeyLike): KeyAction | null {
  if (!e.ctrlKey || e.altKey || e.metaKey) return null;
  if (e.key === 'Tab') return { kind: 'step', dir: e.shiftKey ? -1 : 1 };
  if (e.key === '=' || e.key === '+') return { kind: 'zoom', op: 'in' };
  if (e.key === '-' || e.key === '_') return { kind: 'zoom', op: 'out' };
  if (e.key === '0') return e.shiftKey ? null : { kind: 'zoom', op: 'fit' };
  if (/^[1-9]$/.test(e.key)) return e.shiftKey ? null : { kind: 'go', n: Number(e.key) };
  const k = e.key.toLowerCase();
  if (k === 'l') return e.shiftKey ? null : { kind: 'focus-field' };
  if (k === 'w') return e.shiftKey ? null : { kind: 'close' };
  if (k === 't') return e.shiftKey ? { kind: 'reopen' } : null;
  return null;
}
