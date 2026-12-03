/**
 * The side panel's pop-out window (decision 54's 167a; the chart-first window's step 4): where it opens, and whether it was open when the
 * app last quit, so it opens again where it was. Window placement is the desktop's, not the page's: it is kept in its own small file,
 * `panel-window.json` in the run's data folder (a simulated run has its own), `{"version":1,"open":true,"bounds":{...}}`, read leniently
 * (anything it can't read is "closed, nowhere yet") and written whole through a temporary file. No Electron here: placement is pure, and
 * the file's reads and writes are given.
 */
import { rename, readFile, writeFile } from 'node:fs/promises';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PanelWindowState {
  open: boolean;
  bounds: Rect | null;
}

export const PANEL_WINDOW_FILE = 'panel-window.json';
/** A first pop-out's width; the panel's own width runs 280 to 520 px, and a pop-out may be any size from its minimum. */
export const PANEL_WINDOW_WIDTH = 420;
export const PANEL_WINDOW_MIN = { width: 280, height: 320 } as const;
/**
 * How much of saved bounds' top must lie on one screen for them to be used again: a strip this wide and as tall as a title bar, so the
 * window can be grabbed and moved (a screen unplugged, or moved, since leaves less).
 */
const MIN_VISIBLE_PX = 100;
const TITLE_BAR_PX = 30;

export const CLOSED: PanelWindowState = { open: false, bounds: null };

const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);

function rectOf(v: unknown): Rect | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  if (!whole(r.x) || !whole(r.y) || !whole(r.width) || !whole(r.height)) return null;
  if (r.width < PANEL_WINDOW_MIN.width || r.height < PANEL_WINDOW_MIN.height || r.width > 20_000 || r.height > 20_000) return null;
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

/** The file's text as a state; anything unreadable is closed with no bounds. */
export function parsePanelWindowState(text: string | null): PanelWindowState {
  if (text === null) return CLOSED;
  try {
    const v = JSON.parse(text) as Record<string, unknown> | null;
    if (typeof v !== 'object' || v === null || v.version !== 1) return CLOSED;
    return { open: v.open === true, bounds: rectOf(v.bounds) };
  } catch {
    return CLOSED;
  }
}

export function panelWindowStateText(s: PanelWindowState): string {
  return JSON.stringify({ version: 1, open: s.open, bounds: s.bounds });
}

/** How wide and how tall the part two rectangles share is (0 and 0 when they share none). */
function overlap(a: Rect, b: Rect): { w: number; h: number } {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? { w, h } : { w: 0, h: 0 };
}

/**
 * Where the pop-out opens: its saved bounds when at least 100 px of their top 30 px (the title bar) lie on one screen now; otherwise the first screen that isn't
 * the main window's (the pop-out's place, "the second screen"), at its left edge and its full height; otherwise the main window's screen, at
 * its right edge. `screens` are the screens' work areas, `mainScreen` the main window's.
 */
export function placePanel(saved: Rect | null, screens: readonly Rect[], mainScreen: Rect): Rect {
  const titleBar: Rect | null = saved === null ? null : { x: saved.x, y: saved.y, width: saved.width, height: TITLE_BAR_PX };
  if (saved !== null && titleBar !== null && screens.some((s) => overlap(titleBar, s).w >= MIN_VISIBLE_PX && overlap(titleBar, s).h >= TITLE_BAR_PX)) return saved;
  const other = screens.find((s) => overlap(s, mainScreen).w === 0);
  const width = Math.min(PANEL_WINDOW_WIDTH, (other ?? mainScreen).width);
  if (other) return { x: other.x, y: other.y, width, height: other.height };
  return { x: mainScreen.x + mainScreen.width - width, y: mainScreen.y, width, height: mainScreen.height };
}

/** Reads the state file; a missing or unreadable file is closed with no bounds. Never rejects. */
export async function readPanelWindowState(file: string): Promise<PanelWindowState> {
  try {
    return parsePanelWindowState(await readFile(file, 'utf8'));
  } catch {
    return CLOSED;
  }
}

/** Writes the state file whole, through a temporary file. Never rejects: a write that fails is one fixed line, and the state is lost. */
export async function writePanelWindowState(file: string, s: PanelWindowState, log: (line: string) => void): Promise<void> {
  try {
    await writeFile(`${file}.tmp`, panelWindowStateText(s), 'utf8');
    await rename(`${file}.tmp`, file);
  } catch {
    log("the pop-out's place could not be saved");
  }
}
