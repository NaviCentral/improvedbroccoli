/**
 * Main's side of the snapshot horizons' test switch (docs/track-record.md): `IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS`, a comma-separated list of seconds
 * that replaces the snapshot horizons so the packaged check can see snapshots taken within seconds (the real horizons are minutes to days
 * away), reaches the core on its command line. Pure and free of imports, so it can be tested; main works the arguments out at each fork.
 */

/** The environment variable that sets the test horizons. */
export const SNAPSHOT_HORIZONS_VARIABLE = 'IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS';

/**
 * The command-line switch main gives the core's process. The core reads it from its own command line and holds the same text
 * (`SNAPSHOT_HORIZONS_SWITCH` in packages/core/src/track/snapshot-wiring.ts): the core imports nothing from the desktop app, so a test on
 * each side keeps the two equal, and this side's test reads the core's file.
 */
export const SNAPSHOT_HORIZONS_SWITCH = '--improvedbroccoli-snapshot-horizons=';

/** What main passes on: digits, commas and spaces only, 1 to 100 characters. The core checks the list itself (`parseHorizonOverride`). */
const PASSED = /^[0-9, ]{1,100}$/;

/**
 * The extra arguments for the core's fork: the switch with the variable's value, only against the simulated Kalshi and only when the value
 * is digits, commas and spaces (at most 100), and nothing otherwise, so a variable left in the environment can't change what a real run
 * records. A refused value is dropped whole, never trimmed or passed in part.
 */
export function snapshotHorizonsArgs(env: Record<string, string | undefined>, synthetic: boolean): string[] {
  if (synthetic !== true) return [];
  const raw = env[SNAPSHOT_HORIZONS_VARIABLE];
  return typeof raw === 'string' && PASSED.test(raw) ? [`${SNAPSHOT_HORIZONS_SWITCH}${raw}`] : [];
}
