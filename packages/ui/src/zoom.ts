/**
 * The page's zoom (docs/screen.md): the page is laid out for 1920x1000 CSS pixels, and the window's zoom factor scales that layout to fill the
 * window. Pure helpers only; the window's factor itself is the preload's (bridge.ts, `readZoom`). Display only: nothing here touches an order.
 */
export const LAYOUT_WIDTH = 1920;
export const LAYOUT_HEIGHT = 1000;
export const ZOOM_MIN = 0.8;
export const ZOOM_MAX = 2;
export const ZOOM_STEP = 0.1;

/** The owner's choice: follow the window ('fit'), or hold a fixed factor. */
export type ZoomChoice = 'fit' | number;

const clamp = (f: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(f * 100) / 100));

/** The factor that makes the layout fill a window of this size (in device-independent pixels, i.e. CSS pixels times the current factor). */
export function fitFactor(widthDip: number, heightDip: number): number {
  // Rounded down to 0.01, so the page always gets at least the designed area (2565 wide fits at 1.33, not 1.34: review, 2026-11-24).
  const f = Math.floor(Math.min(widthDip / LAYOUT_WIDTH, heightDip / LAYOUT_HEIGHT) * 100 + 1e-9) / 100;
  return Number.isFinite(f) ? clamp(f) : 1;
}

/** One step in or out (dir 1 or -1) from the factor the window has now. */
export function stepZoom(current: number, dir: 1 | -1): number {
  return clamp((Number.isFinite(current) ? current : 1) + dir * ZOOM_STEP);
}

/** The stored choice: 'fit' or a number in range; anything else (missing, garbled, out of range) is 'fit'. */
export function parseZoomChoice(raw: string | null | undefined): ZoomChoice {
  if (raw === null || raw === undefined || raw === 'fit') return 'fit';
  const n = Number(raw);
  return raw.trim() !== '' && Number.isFinite(n) && n >= ZOOM_MIN && n <= ZOOM_MAX ? n : 'fit';
}
