/**
 * What main puts on the window's command line for the preload (see `additionalArguments` in main.ts), and how the preload reads it.
 * Kept apart from preload.ts so it can be tested: it imports nothing from Electron.
 */
import type { Environment } from '@improvedbroccoli/protocol'; // type only: nothing of protocol is bundled into the preload

/** Main puts the run's environment on the window's command line with this prefix. */
export const ENVIRONMENT_SWITCH = '--improvedbroccoli-environment=';

/** Main adds this to the window's command line when the run is synthetic (the simulated Kalshi), and nothing otherwise. */
export const SYNTHETIC_SWITCH = '--improvedbroccoli-synthetic=1';

/** The environment named by the first environment switch: exactly `production`, and undefined for anything else (a window started with any other name gets no bridge). */
export function readEnvironment(argv: readonly string[]): Environment | undefined {
  const arg = argv.find((a) => a.startsWith(ENVIRONMENT_SWITCH));
  const value = arg?.slice(ENVIRONMENT_SWITCH.length);
  return value === 'production' ? value : undefined;
}

/** Whether the run is synthetic: the switch is there, exactly. */
export function readSynthetic(argv: readonly string[]): boolean {
  return argv.includes(SYNTHETIC_SWITCH);
}

/**
 * Main adds this to the side panel pop-out's command line (decision 54's 167a: the same page, in its panel mode), and nothing to the main
 * window's. Which window a page is comes from here, never from its address.
 */
export const PANEL_WINDOW_SWITCH = '--improvedbroccoli-window=panel';

/** The window a page is in: the pop-out when the switch is there, exactly; the main window otherwise. */
export function readWindowKind(argv: readonly string[]): 'main' | 'panel' {
  return argv.includes(PANEL_WINDOW_SWITCH) ? 'panel' : 'main';
}
