/**
 * The theme in code: the up-and-down colour option carried to every window, and the colour tokens for what draws on a canvas
 * (the charts and the depth chart), which CSS can't reach.
 *
 * The option is the `upDownColors` setting. It is written on each window's root element as `data-improvedbroccoli-updown`, which tokens.css turns
 * into `--improvedbroccoli-up` and `--improvedbroccoli-down` (and the charts' `--improvedbroccoli-bid` and `--improvedbroccoli-ask`): on the main window from the start, and on any other window given to `themeWindow`. While the settings
 * are loading, or can't be read, the page shows TradingView's colours (the default).
 */
import type { AppSettings } from '@improvedbroccoli/protocol';
import { useSyncExternalStore } from 'react';

/** What the theme needs of the page's settings store: the option, a way to follow it, and a way to have it loaded (the store itself is
 * written later; `startTheme` takes it, where the older code imported it). Its contract: `getSnapshot().settings` always exists, holding
 * the default settings while the settings load and after a failed load; `ensureLoaded` may be called more than once. */
export interface ThemeSettingsSource {
  getSnapshot(): { settings: { upDownColors: AppSettings['upDownColors'] } };
  subscribe(listener: () => void): () => void;
  ensureLoaded(): void;
}

type UpDownColors = AppSettings['upDownColors'];

let upDown: UpDownColors = 'green-red';
/** Changes whenever the canvas colours do. */
let version = 0;
let colors: CanvasColors | undefined;
let source: ThemeSettingsSource | undefined;
/** The windows whose root element carries the option: the main window and any other window given to `themeWindow`. */
const windows = new Set<Window>();
const listeners = new Set<() => void>();

function mark(win: Window): void {
  try {
    win.document.documentElement.dataset.improvedbroccoliUpdown = upDown;
  } catch {
    windows.delete(win); // the window has closed
  }
}

/** Carries the option to `win`'s root element, now and whenever it changes, until the returned function is called. */
export function themeWindow(win: Window): () => void {
  windows.add(win);
  mark(win);
  return () => void windows.delete(win);
}

function follow(): void {
  if (!source) return;
  const next = source.getSnapshot().settings.upDownColors;
  if (next === upDown) return;
  upDown = next;
  version += 1;
  colors = undefined;
  for (const win of [...windows]) mark(win);
  for (const listener of [...listeners]) listener();
}

/** Starts the theme: marks the main window, and from then on follows the saved setting. */
export function startTheme(settings: ThemeSettingsSource): void {
  source = settings;
  themeWindow(window);
  settings.subscribe(follow);
  settings.ensureLoaded();
  follow();
}

/** The colours and font a canvas needs, as the tokens give them (the same in every window). */
export interface CanvasColors {
  bg: string;
  text: string;
  /** For a value read out under the pointer, which stands out from the axes. */
  textStrong: string;
  textSecondary: string;
  textMuted: string;
  border: string;
  grid: string;
  up: string;
  down: string;
  /** The up and down colours for text only (they measure 4.5:1 or more on the sections' black and on the areas' tints, which the chart colours may not). */
  upText: string;
  downText: string;
  /** The charts' bid and ask lines: colours the candles never use, which follow the up-and-down option too. */
  bid: string;
  ask: string;
  accent: string;
  font: string;
}

/** The tokens a canvas draws with, read from the main window's styles (kept until the option changes), each colour as a canvas writes it. */
export function canvasColors(): CanvasColors {
  if (!colors) {
    const style = getComputedStyle(document.documentElement);
    const token = (name: string): string => style.getPropertyValue(name).trim();
    const color = (name: string): string => asCanvasColor(token(name));
    colors = {
      bg: color('--improvedbroccoli-bg'),
      text: color('--improvedbroccoli-text'),
      textStrong: color('--improvedbroccoli-text-strong'),
      textSecondary: color('--improvedbroccoli-text-secondary'),
      textMuted: color('--improvedbroccoli-text-muted'),
      border: color('--improvedbroccoli-border'),
      grid: color('--improvedbroccoli-chart-grid'),
      up: color('--improvedbroccoli-up'),
      down: color('--improvedbroccoli-down'),
      upText: color('--improvedbroccoli-up-text'),
      downText: color('--improvedbroccoli-down-text'),
      bid: color('--improvedbroccoli-bid'),
      ask: color('--improvedbroccoli-ask'),
      accent: color('--improvedbroccoli-accent'),
      font: token('--improvedbroccoli-font'),
    };
  }
  return colors;
}

let probe: CanvasRenderingContext2D | null | undefined;

/**
 * A colour token as a canvas writes it back: `#rrggbb` when it is opaque, `rgba(…)` when it isn't. The packaged build's minifier writes
 * each token in its shortest form (`#000`, a name such as `red`, `#0009` for one with alpha), which `withAlpha` couldn't all read;
 * a canvas reads every form. A token that isn't a colour is returned as it is.
 */
function asCanvasColor(token: string): string {
  probe ??= document.createElement('canvas').getContext('2d');
  if (!probe) return token;
  // A canvas ignores what isn't a colour and keeps its last one: two different last ones tell.
  probe.fillStyle = '#000000';
  probe.fillStyle = token;
  const read = String(probe.fillStyle);
  probe.fillStyle = '#ffffff';
  probe.fillStyle = token;
  return read === String(probe.fillStyle) ? read : token;
}

/** Calls `listener` whenever the canvas colours change (the owner switched the up and down colours); returns the unsubscribe. */
export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** For a component that draws: a number that changes whenever the canvas colours do, so it redraws. */
export function useThemeVersion(): number {
  return useSyncExternalStore(subscribeTheme, () => version);
}

/** `withAlpha` lives in `alpha.ts`, pure, so the pure chart modules can use it without loading the page's theme. */
export { withAlpha } from './alpha';
