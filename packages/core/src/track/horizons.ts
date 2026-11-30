/**
 * When the track record takes its snapshots (docs/track-record.md, "When a snapshot is taken"). Pure: no clock and no network, so every rule here is table-tested. The snapshot service decides when to run them.
 */

/** The 30-second last quote every series takes, the shortest horizon of every set. */
export const LAST_QUOTE_SEC = 30;

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;
const WEEK = 7 * DAY;

/** The longest set: what a monthly-or-longer series takes, and what a frequency not listed here takes. */
const LONGEST: readonly number[] = [28 * DAY, WEEK, DAY, HOUR, 5 * MINUTE, LAST_QUOTE_SEC];

/**
 * Kalshi's frequency words (the series' `frequency` field) and the set each takes, largest first. `one_off`, `custom`
 * and any word Kalshi adds later fall to the longest set, which `plannedHorizons` trims to the event's own listing.
 */
const BY_FREQUENCY: Readonly<Record<string, readonly number[]>> = {
  fifteen_min: [30 * MINUTE, 15 * MINUTE, MINUTE, LAST_QUOTE_SEC],
  hourly: [30 * MINUTE, 15 * MINUTE, MINUTE, LAST_QUOTE_SEC],
  daily: [DAY, HOUR, 5 * MINUTE, LAST_QUOTE_SEC],
  weekly: [WEEK, DAY, HOUR, 5 * MINUTE, LAST_QUOTE_SEC],
  monthly: LONGEST,
  quarterly: LONGEST,
  annual: LONGEST,
};

/**
 * The horizons for a series' frequency, in seconds before the close, largest first, always ending with the 30-second last quote.
 * A frequency that isn't one of Kalshi's known words (or none at all) takes the longest set. Returns a new array each time.
 */
export function horizonsFor(frequency: string | null): number[] {
  // Own-property check: a frequency word such as "constructor" must not find something on Object's prototype.
  const key = frequency?.trim().toLowerCase() ?? '';
  const set = Object.prototype.hasOwnProperty.call(BY_FREQUENCY, key) ? BY_FREQUENCY[key] : undefined;
  return [...(set ?? LONGEST)];
}

/** The earliest of a list of times, ignoring null and anything that isn't a finite number; null when none is left. */
function earliest(times: readonly (number | null)[]): number | null {
  let best: number | null = null;
  for (const t of times) if (t !== null && Number.isFinite(t) && (best === null || t < best)) best = t;
  return best;
}

/** The latest of a list of times, with the same rules as `earliest`. */
function latest(times: readonly (number | null)[]): number | null {
  let best: number | null = null;
  for (const t of times) if (t !== null && Number.isFinite(t) && (best === null || t > best)) best = t;
  return best;
}

/**
 * The event's close: the earliest close among its markets, so that "never at or after the close" holds for every market. Null when no market has one.
 */
export function eventClose(markets: readonly { closeTs: number | null }[]): number | null {
  return earliest(markets.map((m) => m.closeTs));
}

/**
 * The event's open: the latest open among its markets, ignoring a market with none; null when no market has one. The latest, not
 * the earliest, because the snapshot needs every market open: a horizon that falls after the first market opens but before the
 * last would still read a market whose quotes say nothing.
 */
export function eventOpen(markets: readonly { openTs: number | null }[]): number | null {
  return latest(markets.map((m) => m.openTs));
}

/** One snapshot to take: the horizon, and when it falls (Unix seconds). */
export interface PlannedHorizon {
  horizonSec: number;
  atTs: number;
}

/**
 * The snapshots to plan for one event, in the order of `horizons` (largest first, so earliest first). A horizon is skipped when it
 * falls before `open`, the latest open among the event's markets (an event can be listed long before its markets open, and an
 * unopened market's quotes say nothing) and when it falls at or after the close (never a snapshot after
 * trading ends). A horizon exactly at the open is kept: the market is open then. A null `open` skips nothing for being early.
 */
export function plannedHorizons(close: number, open: number | null, horizons: readonly number[]): PlannedHorizon[] {
  const planned: PlannedHorizon[] = [];
  for (const horizonSec of horizons) {
    const atTs = close - horizonSec;
    if (!Number.isFinite(atTs)) continue;
    if (open !== null && atTs < open) continue;
    if (atTs >= close) continue;
    planned.push({ horizonSec, atTs });
  }
  return planned;
}
