/** True while the window has focus (and when there is no document to ask: a server render, a test). */
export function windowHasFocus(): boolean {
  return typeof document === 'undefined' || document.hasFocus();
}

/** Calls `onFocus` each time the window regains focus; returns the unsubscribe. A no-op without a window (a server render). */
export function onWindowFocus(onFocus: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener('focus', onFocus);
  return () => window.removeEventListener('focus', onFocus);
}
