/**
 * A section zoomed within the window (Kenning's decision 56). The zoomed section is the same element, not a copy: a class lifts it to about 90% of
 * its tab's area (`position: absolute` against the tab's pane, over a dimmed backdrop that covers only that pane), so its state, its
 * subscriptions and its draft stay as they were. One section per tab; the zoom belongs to its tab, and a hidden tab (display: none) hides it.
 *
 * It is brought back by the button, a double-click on the heading, Escape (unless a dialog, a menu or a list of its own is open: they take
 * Escape first) or a click on the backdrop.
 */
import { useCallback, useEffect, useState, type RefObject } from 'react';
import { Button } from './controls/Button';
import s from './section-zoom.module.css';

/** Which section of the tab is zoomed (a name, or null), and how to change it. `rootRef` is the tab's element, for its window and its visibility. */
export function useSectionZoom(rootRef: RefObject<HTMLElement | null>): { zoomed: string | null; toggle: (name: string) => void; close: () => void } {
  const [zoomed, setZoomed] = useState<string | null>(null);
  const toggle = useCallback((name: string) => setZoomed((z) => (z === name ? null : name)), []);
  const close = useCallback(() => setZoomed(null), []);
  useEffect(() => {
    if (zoomed === null) return;
    const root = rootRef.current;
    const doc = root?.ownerDocument ?? document;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // A hidden tab's zoom stays (it has no boxes); a popup open in the window takes this Escape for itself.
      if (root && root.getClientRects().length === 0) return;
      // Only one that is on screen: a closed list or menu can stay in the page, hidden, and must not swallow this Escape (seen in the script).
      const open = Array.from(doc.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'));
      if (open.some((el) => el.getClientRects().length > 0)) return;
      setZoomed(null);
    };
    // Capture, so a dialog still in the page at this keystroke is seen before it closes itself.
    doc.addEventListener('keydown', onKey, true);
    return () => doc.removeEventListener('keydown', onKey, true);
  }, [zoomed, rootRef]);
  return { zoomed, toggle, close };
}

/** The classes a section takes: its own, plus the zoom's (a positioned box for the button; lifted while zoomed). */
export function zoomClass(base: string, zoomed: string | null, name: string): string {
  return `${base} ${s.zoomable}${zoomed === name ? ` ${s.zoomed}` : ''}`;
}

/** The small button at the right of a section's heading: ⤢ to zoom, ✕ to bring it back. */
export function ZoomButton({ name, zoomed, onToggle }: { name: string; zoomed: string | null; onToggle: (name: string) => void }) {
  const on = zoomed === name;
  return (
    <Button variant="icon" small className={s.button} aria-label={on ? `Bring ${name} back` : `Zoom ${name}`} title={on ? 'Bring back (Esc)' : 'Zoom'} data-testid="zoom-button" onClick={() => onToggle(name)}>
      {on ? '✕' : '⤢'}
    </Button>
  );
}

/** The dimmed backdrop over the tab's area while a section is zoomed; a click on it brings the section back. */
export function ZoomBackdrop({ zoomed, onClose }: { zoomed: string | null; onClose: () => void }) {
  return zoomed === null ? null : <div className={s.backdrop} data-testid="zoom-backdrop" aria-hidden="true" onClick={onClose} />;
}
