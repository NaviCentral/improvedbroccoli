/**
 * The PC's local day: the `YYYY-MM-DD` an instant falls on by the PC's clock and time zone, and the local midnight that starts it. Pure;
 * the fill catch-up and the account view take them as their default day boundary (a test gives its own).
 */

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** The PC's local date (`YYYY-MM-DD`) of an instant (Unix milliseconds). */
export function pcLocalDate(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The PC's local midnight that starts the day of an instant (Unix milliseconds). */
export function pcLocalMidnight(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
