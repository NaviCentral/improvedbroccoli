/**
 * The words of a series panel's rows (Kenning's decision 63): when an event opens or closes, and how many markets it has. Times are shown in the
 * chosen zone (the computer's own by default): today as the time alone, another day with a short day and date.
 */
import type { SeriesEventRow } from '@improvedbroccoli/protocol';
import { dateIn, parts, zoneOf, type TimeZoneSetting } from '../time-format';

/** "23:00" when the instant falls on the same day as `now`, else "Fri 27 Nov 10:00" (Unix seconds). */
export function whenWords(ts: number, now: number, setting: TimeZoneSetting): string {
  const zone = zoneOf(setting);
  const t = parts(ts, zone, { hour: '2-digit', minute: '2-digit' });
  const time = `${t.hour}:${t.minute}`;
  if (dateIn(ts, setting) === dateIn(now, setting)) return time;
  const d = parts(ts, zone, { weekday: 'short', day: 'numeric', month: 'short' });
  return `${d.weekday} ${d.day} ${d.month} ${time}`;
}

/** "closes 23:00" for an open row, "opens Fri 27 Nov 10:00" for an upcoming one; '' when Kalshi gave no time. */
export function rowWhen(row: Pick<SeriesEventRow, 'status' | 'openTs' | 'closeTs'>, now: number, setting: TimeZoneSetting): string {
  const ts = row.status === 'open' ? row.closeTs : row.openTs;
  if (ts === null) return '';
  return `${row.status === 'open' ? 'closes' : 'opens'} ${whenWords(ts, now, setting)}`;
}

/** "6 markets", "1 market". */
export function marketsWords(n: number): string {
  return `${n} ${n === 1 ? 'market' : 'markets'}`;
}
