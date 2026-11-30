/**
 * (In the protocol package because the core's candle builder and the page's band chart must cut bars in the same places.)
 * Where bars open: 1-minute and hourly bars on the minute and the hour, daily bars at midnight US Eastern (Kalshi
 * stamps a daily bar at the Eastern midnight that ENDS it; its open is the previous one). Times are Unix seconds.
 */
import { DERIVED_PERIODS, type DerivedPeriod, type NativePeriod, type Period } from './periods';

const EASTERN = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
});

function easternParts(ts: number): { y: number; m: number; d: number; h: number; min: number } {
  const p: Record<string, number> = {};
  for (const part of EASTERN.formatToParts(new Date(ts * 1000))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return { y: p.year!, m: p.month!, d: p.day!, h: p.hour!, min: p.minute! };
}

/** Midnight US Eastern at the start of the Eastern calendar day that contains `ts`. */
export function easternMidnightAtOrBefore(ts: number): number {
  const { y, m, d } = easternParts(ts);
  // Eastern is UTC-4 (summer) or UTC-5 (winter); the one that lands on 00:00 Eastern is the midnight. The clocks change at
  // 02:00, so midnight itself is never skipped or repeated.
  for (const offsetHours of [4, 5]) {
    const candidate = Date.UTC(y, m - 1, d, offsetHours) / 1000;
    const p = easternParts(candidate);
    if (p.h === 0 && p.min === 0 && p.d === d) return candidate;
  }
  throw new RangeError('no Eastern midnight found'); // cannot happen for a real date
}

/**
 * The open time of the bar of this period that contains `ts`.
 *
 * A daily bar is stamped by Kalshi with the Eastern midnight that ENDS it, and improvedbroccoli derives its open as that end minus 24
 * hours, which is an hour off the true midnight on the two clock-change days. Live bars use the same rule, so a bar
 * built from trades and the same bar from REST have the same open time on every day of the year: its end is the first
 * Eastern midnight strictly after `ts`.
 *
 * The timeframes improvedbroccoli builds itself are laid out from Eastern midnight, like the daily bar: see `derivedBucket`.
 */
export function barOpen(ts: number, periodMinutes: Period): number {
  if (periodMinutes === 1440) return nextEasternMidnight(ts) - 86_400;
  if (isDerived(periodMinutes) && periodMinutes >= 120) return derivedBucket(ts, periodMinutes).open;
  const seconds = periodMinutes * 60;
  return Math.floor(ts / seconds) * seconds;
}

/** The first Eastern midnight strictly after `ts`. */
export function nextEasternMidnight(ts: number): number {
  return easternMidnightAtOrBefore(easternMidnightAtOrBefore(ts) + 36 * 3600);
}

/** When the bar that opens at `open` ends. A daily bar is 24 hours long in improvedbroccoli's terms (see `barOpen`). */
export function barEnd(open: number, periodMinutes: Period): number {
  if (isDerived(periodMinutes) && periodMinutes >= 120) return derivedBucket(open, periodMinutes).end;
  return open + periodMinutes * 60;
}

const DERIVED = new Set<number>(DERIVED_PERIODS);
/** Whether improvedbroccoli builds this timeframe itself from native bars. */
export function isDerived(periodMinutes: number): periodMinutes is DerivedPeriod {
  return DERIVED.has(periodMinutes);
}

/** The native bars a timeframe is built from: 1-minute bars below an hour, 1-hour bars above. */
export function sourcePeriod(periodMinutes: Period): NativePeriod {
  if (periodMinutes === 1 || periodMinutes === 60 || periodMinutes === 1440) return periodMinutes;
  return periodMinutes < 60 ? 1 : 60;
}

/**
 * The bucket of a timeframe of two hours or more that contains `ts`: the Eastern day is cut from its midnight into buckets of
 * the period, so 4-hour bars open at 00, 04, 08, 12, 16 and 20 Eastern. A clock-change day is 23 or 25 hours long: it holds
 * length / period buckets rounded (a half rounds down), and the last one is shorter or longer to end at the next midnight (never
 * a sliver of half a bar or less on its own, which would share a chart slot with the next day's first bar). Buckets below two hours need none of this: Eastern is a whole
 * number of hours from UTC, so they sit on the same grid as the clock.
 */
export function derivedBucket(ts: number, periodMinutes: Period): { open: number; end: number } {
  const mid = easternMidnightAtOrBefore(ts);
  const nextMid = nextEasternMidnight(ts);
  const seconds = periodMinutes * 60;
  const buckets = Math.max(1, Math.ceil((nextMid - mid) / seconds - 0.5)); // rounded, a half down: 11.5 -> 11, 12.5 -> 12, 5.75 -> 6
  const index = Math.min(Math.floor((ts - mid) / seconds), buckets - 1);
  return { open: mid + index * seconds, end: index === buckets - 1 ? nextMid : mid + (index + 1) * seconds };
}
