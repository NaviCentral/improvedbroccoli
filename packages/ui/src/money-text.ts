/**
 * Money, contracts and clock times as the window shows them. Pure formatting: the window computes no money, it formats what the
 * core computed. Units: a side's price in $0.0001 (1 to 9999), counts in 0.01 contracts, money in $0.000001.
 */

const MINUS = '−';

/** A price in cents without the sign: 2500 → "25", 2550 → "25.5", 2555 → "25.55". */
function centsPlain(units: number): string {
  const whole = Math.floor(units / 100);
  const frac = units % 100;
  if (frac === 0) return String(whole);
  return `${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}`;
}

/** $0.0001 units as cents: 2500 → "25¢", 2550 → "25.5¢", 2555 → "25.55¢". */
export function centsText(units: number): string {
  if (!Number.isSafeInteger(units) || units < 0) return 'unknown';
  return `${centsPlain(units)}¢`;
}

/** Floors toward minus infinity and keeps the remainder positive, with whole numbers only. */
function splitMicros(micros: number): { floor: number; rem: number } {
  const rem = ((micros % 10_000) + 10_000) % 10_000;
  return { floor: (micros - rem) / 10_000, rem };
}

function groupThousands(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function dollarsOfCents(cents: number): string {
  const abs = Math.abs(cents);
  const text = `$${groupThousands(Math.floor(abs / 100))}.${String(abs % 100).padStart(2, '0')}`;
  return cents < 0 ? `${MINUS}${text}` : text;
}

/** $0.000001 units as dollars to the cent, rounded up (costs, fees and losses): 250_001 → "$0.26". */
export function dollarsUp(micros: number): string {
  if (!Number.isSafeInteger(micros)) return 'unknown';
  const { floor, rem } = splitMicros(micros);
  return dollarsOfCents(rem > 0 ? floor + 1 : floor);
}

/** $0.000001 units as dollars to the cent, rounded down (gains): 259_999 → "$0.25". */
export function dollarsDown(micros: number): string {
  if (!Number.isSafeInteger(micros)) return 'unknown';
  return dollarsOfCents(splitMicros(micros).floor);
}

/** 0.01-contract units: 100 → "1", 150 → "1.5", 101 → "1.01". */
export function contractsText(count: number): string {
  if (!Number.isSafeInteger(count) || count < 0) return 'unknown';
  return centsPlain(count);
}

/** A Unix ms time as the PC's local "HH:MM". Null for anything that is not a time. */
export function clockText(ms: unknown): string | null {
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * A time as the owner reads it at `nowMs`: "HH:MM" local time, with " tomorrow" when it falls on a later local date than today's,
 * since the time of day alone would read as already past. Null for a non-time.
 */
export function clockUntilText(ms: unknown, nowMs: number = Date.now()): string | null {
  const clock = clockText(ms);
  if (clock === null) return null;
  const end = new Date(ms as number);
  const now = new Date(nowMs);
  if (Number.isNaN(now.getTime())) return clock;
  const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return endDay > today ? `${clock} tomorrow` : clock;
}
