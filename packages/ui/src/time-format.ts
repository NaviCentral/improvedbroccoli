/**
 * Showing times in the chosen zone. Everything stored and passed around is a Unix-seconds instant;
 * this is the only place a zone is applied.
 *
 * - `local` is the computer's zone, the default. `utc` and `eastern` (US Eastern, Kalshi's clock) are the options.
 * - A daily bar is labelled by the Eastern trading date it covers, whatever zone is chosen, because its
 *   boundaries are Eastern midnights.
 */
import type { AttestationLevel } from '@improvedbroccoli/protocol';

export type TimeZoneSetting = 'local' | 'utc' | 'eastern';

export const TIME_ZONES: readonly { id: TimeZoneSetting; label: string }[] = [
  { id: 'local', label: 'Local' },
  { id: 'utc', label: 'UTC' },
  { id: 'eastern', label: 'US Eastern' },
];

export const isTimeZoneSetting = (v: unknown): v is TimeZoneSetting => v === 'local' || v === 'utc' || v === 'eastern';

const EASTERN = 'America/New_York';

/** The IANA zone for a setting; undefined means the computer's own. */
export function zoneOf(setting: TimeZoneSetting): string | undefined {
  return setting === 'utc' ? 'UTC' : setting === 'eastern' ? EASTERN : undefined;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
export function parts(ts: number, zone: string | undefined, options: Intl.DateTimeFormatOptions): Record<string, string> {
  const key = `${zone ?? 'local'}|${JSON.stringify(options)}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', ...options });
    formatters.set(key, f);
  }
  const out: Record<string, string> = {};
  for (const p of f.formatToParts(ts * 1000)) out[p.type] = p.value;
  return out;
}

/** A mark's kind, as Lightweight Charts numbers them. */
export const TickMark = { Year: 0, Month: 1, DayOfMonth: 2, Time: 3, TimeWithSeconds: 4 } as const;

/**
 * The Eastern trading date a daily bar covers. A bar's time is its open, Eastern midnight give or take the
 * hour a clock change moves it, so twelve hours later is safely inside the day.
 */
export function tradingDate(openTs: number): { year: string; month: string; day: string; weekday: string } {
  const p = parts(openTs + 12 * 3600, EASTERN, { year: 'numeric', month: 'short', day: 'numeric', weekday: 'short' });
  return { year: p.year!, month: p.month!, day: p.day!, weekday: p.weekday! };
}

/** The label for an axis mark. */
export function formatTick(ts: number, mark: number, setting: TimeZoneSetting, daily: boolean): string {
  if (daily) {
    const d = tradingDate(ts);
    return mark === TickMark.Year ? d.year : mark === TickMark.Month ? d.month : `${d.month} ${d.day}`;
  }
  const p = parts(ts, zoneOf(setting), { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  switch (mark) {
    case TickMark.Year:
      return p.year!;
    case TickMark.Month:
      return p.month!;
    case TickMark.DayOfMonth:
      return `${p.month} ${p.day}`;
    case TickMark.TimeWithSeconds:
      return `${p.hour}:${p.minute}:${p.second}`;
    default:
      return `${p.hour}:${p.minute}`;
  }
}

/** The label for the crosshair: the full date, and for intraday bars the time and zone. */
export function formatCrosshair(ts: number, setting: TimeZoneSetting, daily: boolean): string {
  if (daily) {
    const d = tradingDate(ts);
    return `${d.weekday}, ${d.month} ${d.day}, ${d.year} (trading day, ET)`;
  }
  return formatInstant(ts, setting);
}

/** A full instant in the chosen zone, for headers and tooltips: "Fri, Nov 6, 2026, 14:05 EST". */
export function formatInstant(ts: number, setting: TimeZoneSetting): string {
  const p = parts(ts, zoneOf(setting), {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  return `${p.weekday}, ${p.month} ${p.day}, ${p.year}, ${p.hour}:${p.minute} ${p.timeZoneName}`;
}

/** "in 2 days 4 hours", "in 35 minutes", "3 hours ago": the time to or since an instant, for the attestation date. */
export function describeRemaining(expiresAt: number, now: number): string {
  const diff = expiresAt - now;
  const abs = Math.abs(diff);
  const days = Math.floor(abs / 86_400);
  const hours = Math.floor((abs % 86_400) / 3600);
  const minutes = Math.floor((abs % 3600) / 60);
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const span =
    days > 0 ? `${plural(days, 'day')}${hours > 0 ? ` ${plural(hours, 'hour')}` : ''}` : hours > 0 ? plural(hours, 'hour') : plural(Math.max(minutes, 1), 'minute');
  return diff >= 0 ? `in ${span}` : `${span} ago`;
}


/**
 * The attestation pill's compact text: its first words carry the state, the full sentence being in the pill's tooltip.
 * `Location OK · 7 d` (whole days left; `· 5 h` under a day), `Location expires in 2 d` (warning; `in 5 h` under a day),
 * `Location expired`, and `Location: unknown` when no expiry is known.
 */
export function attestationLabel(level: AttestationLevel, expiresAt: number | null, now: number): string {
  if (expiresAt === null || level === 'unknown') return 'Location: unknown';
  // The expiry time decides, not only the level: the level comes from the last status read, every 60 s, so it can still say `warn` for
  // up to a minute after the expiry has passed.
  if (level === 'expired' || expiresAt <= now) return 'Location expired';
  const left = Math.max(0, expiresAt - now);
  const days = Math.floor(left / 86_400);
  const hours = Math.floor(left / 3600);
  const span = days >= 1 ? `${days} d` : hours >= 1 ? `${hours} h` : '<1 h';
  return level === 'warn' ? `Location expires in ${span}` : `Location OK · ${span}`;
}

/** The calendar fields of an instant in a zone, as numbers (the hour on a 24-hour clock, 0 to 23). */
function civil(ts: number, zone: string | undefined): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const p = parts(ts, zone, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute), s: Number(p.second) };
}

/** The day count of a calendar date (days from 1970-01-01), counted by the date alone so that no zone is involved; `Date.UTC` would turn years 0 to 99 into 19xx. */
function dayCount(y: number, mo: number, d: number): number {
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  return date.getTime() / 86_400_000;
}

/** How far ahead of UTC a zone's clock is at an instant, in minutes (negative behind it; half-hour zones give 30 or 45). */
function offsetMinutes(ts: number, zone: string | undefined): number {
  const c = civil(ts, zone);
  const asUtc = dayCount(c.y, c.mo, c.d) * 86_400 + c.h * 3600 + c.mi * 60 + c.s;
  return Math.round((asUtc - Math.floor(ts)) / 60);
}

/** "UTC" for no offset, else "UTC−5" or "UTC+5:30": U+2212 for the minus, and the minutes only when the offset isn't whole hours. */
export function utcOffsetLabel(minutes: number): string {
  if (minutes === 0) return 'UTC';
  const abs = Math.abs(minutes);
  const rest = abs % 60;
  return `UTC${minutes < 0 ? '−' : '+'}${Math.floor(abs / 60)}${rest > 0 ? `:${String(rest).padStart(2, '0')}` : ''}`;
}

/** The clock's text: "14:05:23 UTC−5" (24-hour, seconds, the zone's UTC offset at that moment; "UTC" for UTC itself). */
export function formatClock(nowMs: number, setting: TimeZoneSetting): string {
  const zone = zoneOf(setting);
  const ts = Math.floor(nowMs / 1000);
  const c = civil(ts, zone);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(c.h)}:${two(c.mi)}:${two(c.s)} ${utcOffsetLabel(offsetMinutes(ts, zone))}`;
}

/** The clock menu's choices: the shared time zone setting, the exchange's clock named as the chart's bottom bar names it. */
export const CLOCK_ZONES: readonly { value: TimeZoneSetting; label: string }[] = [
  { value: 'local', label: 'Local' },
  { value: 'utc', label: 'UTC' },
  { value: 'eastern', label: 'Exchange (US Eastern)' },
];

/** A calendar date as the zone has it, "YYYY-MM-DD" (the Go to dialog's starting value). */
export function dateIn(ts: number, setting: TimeZoneSetting): string {
  const c = civil(Math.floor(ts), zoneOf(setting));
  return `${String(c.y).padStart(4, '0')}-${String(c.mo).padStart(2, '0')}-${String(c.d).padStart(2, '0')}`;
}

/**
 * The instant (Unix seconds) a "YYYY-MM-DD" day starts in the zone, or null for text that isn't a real date. The first
 * instant whose date there is that day is searched for, so a day of 23 or 25 hours (a clock change) is right, and so is a zone whose
 * clock jumps over midnight (the day then starts at the jump). Zone offsets run from UTC-12 to UTC+14, so the start lies within a
 * day and a half of the date's UTC midnight.
 */
export function dayStartIn(date: string, setting: TimeZoneSetting): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const wanted = dayCount(y, mo, d);
  // Not a real date: a month or day out of range, or one that rolls over ("2026-02-30").
  const check = new Date(0);
  check.setUTCFullYear(y, mo - 1, d);
  if (mo < 1 || mo > 12 || d < 1 || check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  const zone = zoneOf(setting);
  const reached = (ts: number) => {
    const c = civil(ts, zone);
    return dayCount(c.y, c.mo, c.d) >= wanted;
  };
  // 15 hours before the UTC midnight is on an earlier day anywhere (offsets are at most +14), and 13 hours after it is on this day or later (at least -12).
  let lo = wanted * 86_400 - 15 * 3600; // not reached
  let hi = wanted * 86_400 + 13 * 3600; // reached
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (reached(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}
