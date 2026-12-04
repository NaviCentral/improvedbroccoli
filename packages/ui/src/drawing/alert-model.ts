/**
 * Alerts on an instrument's drawings and prices (decision 57, 178a and 179a; docs/plan.md, "The parity phase, in detail", slice 1,
 * step 5), pure: where an alert's line or area is at a time, whether a move of the price from one reading to the next meets its
 * condition, and which alerts fire at a step of the chart. They run in the page, on every open tab showing the instrument (178a), on
 * the prices the chart reads, in the drawings' terms (an event market's YES view's).
 *
 * - **A line's value at a time:** a price's, and a horizontal line's, at any time; a horizontal ray's from its anchor on; a trend
 *   line's between its anchors only (TradingView's draws no farther: whether its alert reads the line extended is unverified); a ray's
 *   from its first anchor on, in the direction of its second.
 * - **An area at a time:** a rectangle's prices within its span; a parallel channel's between its two lines, within its base line's
 *   span; none outside.
 * - **The conditions** (TradingView's): crossing, the price from one side of the line at the last reading to the other side or onto it
 *   now (up or down, or either); greater than or less than, the price beyond the line now; entering or exiting, the price outside the
 *   area (or the area not there) at the last reading and inside now, or the other way.
 * - **The triggers** (TradingView's): only once, as it happens (then stopped); once per bar, as it happens, at most once in a bar;
 *   once per bar close, at each bar's close, read against the close before. As it happens is each reading of the chart (a perp's latest
 *   candles every 5 s in view, 30 s hidden with an alert; an event market's live bars).
 * - **The first reading** of an instrument (or of an interval or view changed) is where the price is, not a move: nothing fires on it,
 *   as a chart's first read announces no detection (171a).
 */
import type { AlertCondition, AlertTrigger, Drawing, DrawingAlert } from '@improvedbroccoli/protocol';
import { channelOffset } from './drawing-model';

/** A reading of the price: a bar's time (its start, Unix seconds) and the price then, in the drawings' terms. */
export interface Reading {
  time: number;
  price: number;
}

/** A line between two anchors at a time, as far along as the time is (any time: the line is not cut off here). */
const along = (a: { time: number; price: number }, b: { time: number; price: number }, time: number): number =>
  b.time === a.time ? a.price : a.price + ((b.price - a.price) * (time - a.time)) / (b.time - a.time);

/** The value an alert's line has at a time: its price, or its drawing's line's there; null where the line isn't (or isn't a line). */
export function lineAt(target: Drawing | { price: number }, time: number): number | null {
  if (!('kind' in target)) return target.price;
  const [a, b] = target.points;
  if (!a) return null;
  switch (target.kind) {
    case 'horizontalLine':
      return a.price;
    case 'horizontalRay':
      return time >= a.time ? a.price : null;
    case 'trendLine':
      return b && time >= Math.min(a.time, b.time) && time <= Math.max(a.time, b.time) ? along(a, b, time) : null;
    case 'ray':
      return b && (b.time >= a.time ? time >= a.time : time <= a.time) ? along(a, b, time) : null;
    default:
      return null;
  }
}

/** The prices an alert's area spans at a time (a rectangle's, a channel's), or null where it isn't (or isn't an area). */
export function areaAt(d: Drawing, time: number): { low: number; high: number } | null {
  const [a, b] = d.points;
  if (!a || !b || time < Math.min(a.time, b.time) || time > Math.max(a.time, b.time)) return null;
  if (d.kind === 'rectangle') return { low: Math.min(a.price, b.price), high: Math.max(a.price, b.price) };
  if (d.kind !== 'parallelChannel') return null;
  const base = along(a, b, time);
  const other = base + channelOffset(d.points);
  return { low: Math.min(base, other), high: Math.max(base, other) };
}

/** Whether the price's move from `before` to `now` meets the condition on the target (a drawing, or a price). */
export function meets(condition: AlertCondition, target: Drawing | { price: number }, before: Reading, now: Reading): boolean {
  if (condition === 'entering' || condition === 'exiting') {
    if (!('kind' in target)) return false;
    const inside = (r: Reading) => {
      const area = areaAt(target, r.time);
      return area !== null && r.price >= area.low && r.price <= area.high;
    };
    return condition === 'entering' ? !inside(before) && inside(now) : inside(before) && !inside(now);
  }
  const [was, is] = [lineAt(target, before.time), lineAt(target, now.time)];
  if (is === null) return false;
  if (condition === 'greaterThan') return now.price > is;
  if (condition === 'lessThan') return now.price < is;
  if (was === null) return false;
  const up = before.price < was && now.price >= is;
  const down = before.price > was && now.price <= is;
  return condition === 'crossingUp' ? up : condition === 'crossingDown' ? down : up || down;
}

/** What the alerts were last read against: the chart they belong to, the last reading, the last closed bar, and each alert's bar it last fired in. */
export interface AlertsState {
  key: string;
  last: Reading | null;
  closed: Reading | null;
  firedIn: Readonly<Record<string, number>>;
}

export const NO_ALERTS_STATE: AlertsState = { key: '', last: null, closed: null, firedIn: {} };

export interface AlertsInput {
  /** The instrument, interval and view the readings are of: a change starts afresh. */
  key: string;
  alerts: readonly DrawingAlert[];
  drawings: readonly Drawing[];
  /** The price now (the bar in progress's), and the last closed bar's close; null when there is none. */
  latest: Reading | null;
  closed: Reading | null;
}

const LIVE: readonly AlertTrigger[] = ['once', 'perBar'];

/**
 * One step of the alerts at a reading of the chart: those whose condition the price's move meets, as their trigger lets them fire
 * (`fired`, in their order); an only-once alert that fires is for the caller to stop. A stopped alert, or one whose drawing is gone,
 * never fires.
 */
export function alertsStep(s: AlertsState, i: AlertsInput): { state: AlertsState; fired: DrawingAlert[] } {
  const fresh = i.key !== s.key;
  const base = fresh ? { ...NO_ALERTS_STATE, key: i.key } : s;
  const fired: DrawingAlert[] = [];
  const firedIn = { ...base.firedIn };
  const moved = !fresh && base.last !== null && i.latest !== null && (i.latest.time !== base.last.time || i.latest.price !== base.last.price);
  const closedAnew = !fresh && base.closed !== null && i.closed !== null && i.closed.time > base.closed.time;
  for (const a of i.alerts) {
    if (a.stopped) continue;
    const target = a.drawing !== undefined ? i.drawings.find((d) => d.id === a.drawing) : a.price !== undefined ? { price: a.price } : undefined;
    if (!target) continue;
    if (LIVE.includes(a.trigger)) {
      if (!moved || !meets(a.condition, target, base.last!, i.latest!)) continue;
      if (a.trigger === 'perBar' && firedIn[a.id] === i.latest!.time) continue;
      firedIn[a.id] = i.latest!.time;
      fired.push(a);
    } else if (closedAnew && meets(a.condition, target, base.closed!, i.closed!)) {
      fired.push(a);
    }
  }
  return { state: { key: base.key, last: i.latest ?? base.last, closed: i.closed ?? base.closed, firedIn }, fired };
}

const CONDITION_WORDS: Readonly<Record<AlertCondition, string>> = {
  crossing: 'Crossing',
  crossingUp: 'Crossing up',
  crossingDown: 'Crossing down',
  greaterThan: 'Greater than',
  lessThan: 'Less than',
  entering: 'Entering',
  exiting: 'Exiting',
};
const TRIGGER_WORDS: Readonly<Record<AlertTrigger, string>> = { once: 'Only once', perBar: 'Once per bar', perBarClose: 'Once per bar close' };

export const conditionWords = (c: AlertCondition): string => CONDITION_WORDS[c];
export const triggerWords = (t: AlertTrigger): string => TRIGGER_WORDS[t];

/** A new alert's id, once among `list`: `a` and one more than the highest number of an id there (`a1` for the first). */
export function nextAlertId(list: readonly DrawingAlert[]): string {
  let top = 0;
  for (const a of list) {
    const m = /^a(\d{1,9})$/.exec(a.id);
    if (m) top = Math.max(top, Number(m[1]));
  }
  return `a${top + 1}`;
}
