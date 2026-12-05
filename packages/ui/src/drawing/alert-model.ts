/**
 * Alerts on an instrument's drawings and prices (decision 57, 178a and 179a; docs/plan.md, "The parity phase, in detail", slice 1,
 * step 5), pure: where an alert's line or area is at a time, whether a move of the price from one reading to the next meets its
 * condition, and which alerts fire at a step of the chart. They run in the page, on every open tab showing the instrument (178a), on
 * the prices the chart reads, in the drawings' terms (an event market's YES view's).
 *
 * - **A line's value at a time:** a price's, and a horizontal line's, at any time; a horizontal ray's from its anchor on; a trend
 *   line's from its earlier anchor on, read on to the right past its later one (the owner, 2026-12-04, at slice 1's gate: a line drawn
 *   over past bars alerts on its break; whether TradingView's alert reads it so is unverified); a ray's from its first anchor on, in
 *   the direction of its second, and one drawn back in time read on to the right past its first anchor too, as a trend line is.
 * - **An area at a time:** a parallel channel's between its two lines, from its base line's earlier anchor on (read on to the right as
 *   a trend line is); a rectangle's prices within its span only; none outside.
 * - **The conditions** (TradingView's): crossing, the price from one side of the line at the last reading to the other side or onto it
 *   now (up or down, or either); greater than or less than, the price beyond the line now; entering or exiting, the price outside the
 *   area (or the area not there) at the last reading and inside now, or the other way.
 * - **The triggers** (TradingView's): only once, as it happens (then stopped); once per bar, as it happens, at most once in a bar;
 *   once per bar close, at each bar's close, read against the close before. As it happens is each reading of the chart (a perp's latest
 *   candles every 5 s in view, 30 s hidden with an alert; an event market's live bars).
 * - **The first reading** of an instrument (or of an interval or view changed) is where the price is, not a move: nothing fires on it,
 *   as a chart's first read announces no detection (171a).
 * - **An event market's NO view:** the alerts are kept in the YES view's terms, as the drawings are, so a price is turned over
 *   (`shownPrice`) and so is a condition with a way (`viewedCondition`: NO up is YES down, NO greater is YES less); one set in the NO
 *   view means what it said there, and reads in each view in that view's terms.
 * - **An alert that can't fire:** one on a rectangle whose span ends before the latest bar (`canFire`); its area isn't there to
 *   enter or leave; one on an indicator this version doesn't have, or on a line it doesn't draw. It is said so in the dialog and the
 *   list, and a hidden tab doesn't read on for it.
 * - **An alert on an indicator** (decision 58, 186a; slice 2, step 1): on one of its lines or the price, against a value, the price or
 *   another of its lines, or between two of its lines; stepped on the bars of the interval and view it was set at (`indicatorAlertsStep`),
 *   its indicator computed over them as the chart computes it (`detect`'s), with the same conditions (`lineMet`, `areaMet`) and
 *   triggers: as it happens, against its own values at the last reading (an average moves as its bar forms); at a bar's close, the
 *   bar closed against the one before. A new alert's first reading is where it is, as an instrument's is.
 */
import { indicatorDef, paramsOf, type Series } from '@improvedbroccoli/detect';
import { MAX_ALERTS, MAX_PERP_CANDLE_BARS, parseAlerts, type AlertCondition, type AlertTrigger, type ChartInterval, type Drawing, type DrawingAlert, type IndicatorAlertOn, type IndicatorOperand } from '@improvedbroccoli/protocol';
import type { ChartPoint } from '../chart/bar-grid';
import { dayStartOf, intervalLabel, lookback } from '../chart/candle-model';
import { LATEST_BARS } from '../perp/perp-chart-model';
import { closedBars } from '../chart/detection-model';
import { barsOf, chartDays, legendName } from '../chart/indicator-model';
import { channelOffset, drawingWords, shownPrice } from './drawing-model';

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
      return b && time >= Math.min(a.time, b.time) ? along(a, b, time) : null;
    case 'ray':
      // Drawn back in time, it is there at every time: back along its way, and on to the right past its first anchor.
      return b && (b.time < a.time || time >= a.time) ? along(a, b, time) : null;
    default:
      return null;
  }
}

/** The prices an alert's area spans at a time (a rectangle's, a channel's), or null where it isn't (or isn't an area). */
export function areaAt(d: Drawing, time: number): { low: number; high: number } | null {
  const [a, b] = d.points;
  if (!a || !b || time < Math.min(a.time, b.time)) return null;
  if (d.kind === 'rectangle') return time > Math.max(a.time, b.time) ? null : { low: Math.min(a.price, b.price), high: Math.max(a.price, b.price) };
  if (d.kind !== 'parallelChannel') return null;
  const base = along(a, b, time);
  const other = base + channelOffset(d.points);
  return { low: Math.min(base, other), high: Math.max(base, other) };
}

/** A value watched (`x`: the price, or an indicator's line) and the line it is measured against (`at`) at a reading. */
export interface Pair {
  x: number;
  at: number;
}

/**
 * Whether a move meets a line's condition, `before` the last reading's pair and `now` this one's (null where the line, or the value,
 * isn't there): crossing, from one side at the last reading to the other side or onto the line now (up, down, or either); greater or
 * less than, beyond the line now, wherever it was.
 */
export function lineMet(condition: AlertCondition, before: Pair | null, now: Pair | null): boolean {
  if (now === null) return false;
  if (condition === 'greaterThan') return now.x > now.at;
  if (condition === 'lessThan') return now.x < now.at;
  if (before === null) return false;
  const up = before.x < before.at && now.x >= now.at;
  const down = before.x > before.at && now.x <= now.at;
  return condition === 'crossingUp' ? up : condition === 'crossingDown' ? down : condition === 'crossing' && (up || down);
}

/** Whether a move meets an area's condition, inside the area (its edges counting) at the last reading and now: entering, or exiting. */
export const areaMet = (condition: AlertCondition, wasInside: boolean, isInside: boolean): boolean =>
  condition === 'entering' ? !wasInside && isInside : condition === 'exiting' && wasInside && !isInside;

/** Whether the price's move from `before` to `now` meets the condition on the target (a drawing, or a price). */
export function meets(condition: AlertCondition, target: Drawing | { price: number }, before: Reading, now: Reading): boolean {
  if (condition === 'entering' || condition === 'exiting') {
    if (!('kind' in target)) return false;
    const inside = (r: Reading) => {
      const area = areaAt(target, r.time);
      return area !== null && r.price >= area.low && r.price <= area.high;
    };
    return areaMet(condition, inside(before), inside(now));
  }
  const pair = (r: Reading): Pair | null => {
    const at = lineAt(target, r.time);
    return at === null ? null : { x: r.price, at };
  };
  return lineMet(condition, pair(before), pair(now));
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

/** The state with the alert started afresh (edited, or a new one on a removed one's id): fired in no bar yet. */
export function restarted(s: AlertsState, id: string): AlertsState {
  if (!(id in s.firedIn)) return s;
  const { [id]: _was, ...firedIn } = s.firedIn;
  return { ...s, firedIn };
}

/**
 * The readings a chart's points give, in the drawings' terms (the points are in the view's): the price now, the latest bar with a
 * candle's close, and the last bar closed by `closedBySec` (Unix seconds; as detection judges them, `closedBars`); null when there is none.
 */
export function readingsOf(points: readonly ChartPoint[], interval: ChartInterval, view: 'yes' | 'no', closedBySec: number): { latest: Reading | null; closed: Reading | null } {
  let latest: Reading | null = null;
  for (let i = points.length - 1; i >= 0 && latest === null; i--) {
    const c = points[i]!.candle;
    if (c) latest = { time: points[i]!.time, price: shownPrice(c.close, view) };
  }
  const bar = closedBars(points, interval, closedBySec).at(-1);
  return { latest, closed: bar ? { time: bar.time, price: shownPrice(bar.close, view) } : null };
}

/** The list with each only-once alert among `fired` stopped; null when none is. */
export function stoppedAfter(list: readonly DrawingAlert[], fired: readonly DrawingAlert[]): DrawingAlert[] | null {
  const once = new Set(fired.filter((a) => a.trigger === 'once').map((a) => a.id));
  return once.size === 0 ? null : list.map((a) => (once.has(a.id) ? { ...a, stopped: true as const } : a));
}

/** The last time a drawing's area is there for an alert (a rectangle's span's end), or null where it goes on (every line, and a channel). */
export function endsAt(d: Drawing): number | null {
  const [a, b] = d.points;
  return d.kind === 'rectangle' && a && b ? Math.max(a.time, b.time) : null;
}

/** Whether a drawing ends before the latest bar (`latestSec`, its time; null: none read yet), so an alert on it can't fire. */
export const ended = (d: Drawing, latestSec: number | null): boolean => {
  const end = endsAt(d);
  return end !== null && latestSec !== null && latestSec > end;
};

/** Whether an alert can still fire: not stopped; on a price, on a drawing still there that hasn't ended (`ended`), or on an indicator this version draws, each line it names one of its own. */
export function canFire(a: DrawingAlert, drawings: readonly Drawing[], latestSec: number | null): boolean {
  if (a.stopped) return false;
  if (a.indicator) return indicatorKnown(a.indicator);
  if (a.drawing === undefined) return true;
  const d = drawings.find((x) => x.id === a.drawing);
  return d !== undefined && !ended(d, latestSec);
}

/** A condition as the view shows it, or the other way (the same turn): in the NO view, up is down and greater is less. */
export function viewedCondition(c: AlertCondition, view: 'yes' | 'no'): AlertCondition {
  if (view === 'yes') return c;
  return ({ crossingUp: 'crossingDown', crossingDown: 'crossingUp', greaterThan: 'lessThan', lessThan: 'greaterThan' } as Partial<Record<AlertCondition, AlertCondition>>)[c] ?? c;
}

/** The alert's dialog's answer: its target (a price as typed, as the chart shows it; an indicator, in its own view), its condition and trigger, and whether it interrupts. */
export interface AlertDraft {
  drawing?: string;
  price?: number;
  indicator?: IndicatorAlertOn;
  condition: AlertCondition;
  trigger: AlertTrigger;
  interrupt: boolean;
}

/**
 * The instrument's alerts with the dialog's answer kept, in the drawings' terms (the dialog's are the view's it was asked in; an
 * indicator's keep the view they were set in, so are as asked): the alert edited (`editing`, its id; restarted, so no longer stopped),
 * or a new one added; 'full' when a new one would pass MAX_ALERTS.
 */
export function alertAnswer(list: readonly DrawingAlert[], draft: AlertDraft, view: 'yes' | 'no', editing: string | null): { list: DrawingAlert[]; id: string } | 'full' {
  if (editing === null && list.length >= MAX_ALERTS) return 'full';
  const id = editing ?? nextAlertId(list);
  const made: DrawingAlert = {
    id,
    ...(draft.drawing !== undefined ? { drawing: draft.drawing } : draft.indicator ? { indicator: draft.indicator } : { price: shownPrice(draft.price ?? 0, view) }),
    condition: draft.indicator ? draft.condition : viewedCondition(draft.condition, view),
    trigger: draft.trigger,
    ...(draft.interrupt ? { interrupt: true as const } : {}),
  };
  return { list: editing === null ? [...list, made] : list.map((a) => (a.id === editing ? made : a)), id };
}

/**
 * An alert in words, its prices `format`ted: its condition, and its drawing's words or its price, in the view's terms ("Crossing up
 * Price 31"); an indicator's, in its own ("RSI 14: RSI crossing up 70 (5m)").
 */
export function alertWords(a: DrawingAlert, drawings: readonly Drawing[], view: 'yes' | 'no', format: (price: number) => string): string {
  if (a.indicator) return indicatorAlertWords(a.indicator, a.condition, format);
  const d = drawings.find((x) => x.id === a.drawing);
  return `${conditionWords(viewedCondition(a.condition, view))} ${d ? drawingWords(d, view, format).text : `Price ${format(shownPrice(a.price ?? 0, view))}`}`;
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

/** An indicator alert's indicator, if this version draws it with every line the alert names. */
function indicatorKnown(on: IndicatorAlertOn): boolean {
  const def = indicatorDef(on.kind);
  if (!def) return false;
  const a = on.against;
  const named = [on.subject, ...('lines' in a ? a.lines.map((line) => ({ line })) : 'value' in a ? [] : [a])];
  return named.every((o) => 'price' in o || def.outputs.some((x) => x.key === o.line));
}

/** An indicator alert in words ("RSI 14: RSI crossing up 70 (5m)", "BB 20 2: Price entering Upper and Lower (1h, NO)"), a price-valued line's value `format`ted. */
export function indicatorAlertWords(on: IndicatorAlertOn, condition: AlertCondition, format: (price: number) => string): string {
  const def = indicatorDef(on.kind);
  const name = def ? legendName({ def, params: paramsOf(def, on.params) }) : on.kind;
  const label = (o: IndicatorOperand) => ('price' in o ? 'Price' : (def?.outputs.find((x) => x.key === o.line)?.label ?? o.line));
  const a = on.against;
  const against = 'lines' in a ? `${label({ line: a.lines[0] })} and ${label({ line: a.lines[1] })}` : 'value' in a ? (def?.units === 'plain' ? String(a.value) : format(a.value)) : label(a);
  return `${name}: ${label(on.subject)} ${conditionWords(condition).toLowerCase()} ${against} (${intervalLabel(on.interval)}${on.view === 'no' ? ', NO' : ''})`;
}

/** An indicator alert's sides at a bar: the value watched and what it is measured against (a line's value, or an area's span); null where either isn't there yet. */
type Sides = Pair | { x: number; low: number; high: number } | null;

function sidesAt(on: IndicatorAlertOn, lines: Readonly<Record<string, Series>>, bars: readonly { close: number }[], i: number): Sides {
  const value = (o: IndicatorOperand): number | null => ('price' in o ? (bars[i]?.close ?? null) : (lines[o.line]?.[i] ?? null));
  const x = value(on.subject);
  if (x === null) return null;
  const a = on.against;
  if ('lines' in a) {
    const [p, q] = [value({ line: a.lines[0] }), value({ line: a.lines[1] })];
    return p === null || q === null ? null : { x, low: Math.min(p, q), high: Math.max(p, q) };
  }
  const at = 'value' in a ? a.value : value(a);
  return at === null ? null : { x, at };
}

function sidesMet(condition: AlertCondition, before: Sides, now: Sides): boolean {
  if (condition === 'entering' || condition === 'exiting') {
    const inside = (s: Sides) => s !== null && 'low' in s && s.x >= s.low && s.x <= s.high;
    return areaMet(condition, inside(before), inside(now));
  }
  const pair = (s: Sides): Pair | null => (s !== null && 'at' in s ? s : null);
  return lineMet(condition, pair(before), pair(now));
}

/** What the indicator alerts of one interval and view were last read against: the readings' key, each alert's last reading (its bar's time and its sides), the last closed bar's time, and each alert's bar it last fired in. */
export interface IndicatorAlertsState {
  key: string;
  last: Readonly<Record<string, { time: number; sides: Sides }>>;
  closed: number | null;
  firedIn: Readonly<Record<string, number>>;
}

export const NO_INDICATOR_ALERTS_STATE: IndicatorAlertsState = { key: '', last: {}, closed: null, firedIn: {} };

export interface IndicatorAlertsInput {
  /** The instrument, interval and view the points are of: a change starts afresh. */
  key: string;
  /** The instrument's alerts: those on an indicator at `interval` and `view` are stepped. */
  alerts: readonly DrawingAlert[];
  interval: ChartInterval;
  view: 'yes' | 'no';
  /** That interval's points, in that view's terms; the bars ended by `closedBySec` (Unix seconds) closed. */
  points: readonly ChartPoint[];
  closedBySec: number;
}

/**
 * One step of the indicator alerts of an interval and view at a reading of its bars: those whose condition the move meets, as their
 * trigger lets them fire (`fired`, in their order); an only-once one that fires is for the caller to stop. A stopped alert, or one
 * on an indicator this version doesn't draw, never fires.
 */
export function indicatorAlertsStep(s: IndicatorAlertsState, i: IndicatorAlertsInput): { state: IndicatorAlertsState; fired: DrawingAlert[] } {
  const fresh = i.key !== s.key;
  const base = fresh ? { ...NO_INDICATOR_ALERTS_STATE, key: i.key } : s;
  const bars = barsOf(i.points);
  const closed = closedBars(i.points, i.interval, i.closedBySec).length;
  const closedTime = closed > 0 ? bars[closed - 1]!.time : null;
  const closedAnew = !fresh && base.closed !== null && closedTime !== null && closedTime > base.closed && closed >= 2;
  const computed = new Map<string, Readonly<Record<string, Series>> | null>();
  const last: Record<string, { time: number; sides: Sides }> = {};
  const firedIn = { ...base.firedIn };
  const fired: DrawingAlert[] = [];
  for (const a of i.alerts) {
    const on = a.indicator;
    if (!on || on.interval !== i.interval || on.view !== i.view || a.stopped || bars.length === 0 || !indicatorKnown(on)) continue;
    const key = JSON.stringify([on.kind, on.params]);
    if (!computed.has(key)) {
      const def = indicatorDef(on.kind)!;
      computed.set(key, def.compute(bars, paramsOf(def, on.params), chartDays(i.points[0]?.time ?? 0)));
    }
    const lines = computed.get(key)!;
    if (LIVE.includes(a.trigger)) {
      const now = { time: bars[bars.length - 1]!.time, sides: sidesAt(on, lines, bars, bars.length - 1) };
      const was = base.last[a.id];
      last[a.id] = now;
      // No reading of it yet (a new alert, or the readings started afresh): this one is where it is.
      if (!was || (was.time === now.time && JSON.stringify(was.sides) === JSON.stringify(now.sides))) continue;
      if (!sidesMet(a.condition, was.sides, now.sides)) continue;
      if (a.trigger === 'perBar' && firedIn[a.id] === now.time) continue;
      firedIn[a.id] = now.time;
      fired.push(a);
    } else if (closedAnew && sidesMet(a.condition, sidesAt(on, lines, bars, closed - 2), sidesAt(on, lines, bars, closed - 1))) {
      fired.push(a);
    }
  }
  return { state: { key: base.key, last, closed: closedTime ?? base.closed, firedIn }, fired };
}

/** The indicator alerts' state with the alert started afresh (edited, or a new one on a removed one's id): no reading of it, fired in no bar. */
export function indicatorRestarted(s: IndicatorAlertsState, id: string): IndicatorAlertsState {
  if (!(id in s.last) && !(id in s.firedIn)) return s;
  const { [id]: _read, ...last } = s.last;
  const { [id]: _fired, ...firedIn } = s.firedIn;
  return { ...s, last, firedIn };
}

/**
 * An interval's points as an alert's reads hold them (decision 58, 186a): `incoming`, a read of the latest bars, over `held` from its
 * first point on (a bar read again replaces the one held), those before `keepFrom` (the lookback's start now) let go.
 */
export function mergedPoints(held: readonly ChartPoint[], incoming: readonly ChartPoint[], keepFrom: number): ChartPoint[] {
  const from = incoming[0]?.time;
  return (from === undefined ? [...held] : [...held.filter((p) => p.time < from), ...incoming]).filter((p) => p.time >= keepFrom);
}

/**
 * How far back an alert's reads of an interval hold its bars at `nowSec`: the chart's lookback (`lookback`), and at least to New York's
 * midnight (`dayStartOf`), so an alert on the day's VWAP has the whole session (at 1m, 400 bars are under 7 hours).
 */
export const alertReadFrom = (interval: ChartInterval, nowSec: number): number => Math.min(lookback(interval, nowSec).fromTs, dayStartOf(Math.floor(nowSec)));

/**
 * The windows an alert's read of an interval asks for at `nowSec`, given what it holds: everything it holds (`alertReadFrom`) when it
 * holds nothing or what it holds ends before the latest bars (a sleep), in pieces of at most MAX_PERP_CANDLE_BARS bars, the most one
 * read may span (at 1m, New York's day is up to 1,440 bars), oldest first; else the latest bars (`LATEST_BARS`, as the perp chart's
 * poll); `full` when it is everything.
 */
export function alertReadWindows(interval: ChartInterval, nowSec: number, held: readonly ChartPoint[]): { windows: { fromTs: number; toTs: number }[]; full: boolean } {
  const toTs = Math.floor(nowSec);
  const latestFrom = toTs - LATEST_BARS * interval * 60;
  const last = held.at(-1);
  if (last !== undefined && last.time >= latestFrom - interval * 60) return { windows: [{ fromTs: latestFrom, toTs }], full: false };
  const piece = MAX_PERP_CANDLE_BARS * interval * 60;
  const windows: { fromTs: number; toTs: number }[] = [];
  for (let from = alertReadFrom(interval, nowSec); from < toTs; from += piece) windows.push({ fromTs: from, toTs: Math.min(from + piece, toTs) });
  return { windows, full: true };
}

/**
 * What the alert dialog offers for an indicator: the indicator (its kind and every input, the interval and view), its name ("RSI 14
 * (5m)"), its lines (each output, its label and whether it is a histogram), whether it is drawn over the price, its values' units, and
 * the latest value of each line and of the price in `points` (the indicator's interval's and view's; none given, none known), to start
 * a value from. Null for a kind this version doesn't draw.
 */
export interface IndicatorTarget {
  on: Pick<IndicatorAlertOn, 'kind' | 'params' | 'interval' | 'view'>;
  name: string;
  lines: readonly { key: string; label: string; histogram: boolean }[];
  over: boolean;
  units: 'price' | 'plain';
  latest: Readonly<Record<string, number>>;
  price: number | null;
}

export function indicatorTarget(on: Pick<IndicatorAlertOn, 'kind' | 'params' | 'interval' | 'view'>, points: readonly ChartPoint[]): IndicatorTarget | null {
  const def = indicatorDef(on.kind);
  if (!def) return null;
  const params = paramsOf(def, on.params);
  const bars = barsOf(points);
  const computed = bars.length > 0 ? def.compute(bars, params, chartDays(points[0]?.time ?? 0)) : {};
  const latest: Record<string, number> = {};
  for (const o of def.outputs) {
    const v = [...(computed[o.key] ?? [])].reverse().find((x): x is number => x !== null);
    if (v !== undefined) latest[o.key] = v;
  }
  return {
    on: { kind: on.kind, params, interval: on.interval, view: on.view },
    name: `${legendName({ def, params })} (${intervalLabel(on.interval)}${on.view === 'no' ? ', NO' : ''})`,
    lines: def.outputs.map((o) => ({ key: o.key, label: o.label, histogram: o.style === 'histogram' })),
    over: def.place === 'price',
    units: def.units,
    latest,
    price: bars.at(-1)?.close ?? null,
  };
}

/**
 * A new indicator alert's start, as TradingView's dialog starts: over the price, the price crossing its first line (an average, a
 * band's basis); in a pane of its own, its first line that isn't a histogram crossing its latest value (RSI's, MACD's), 0 when unknown.
 */
export function indicatorStart(t: IndicatorTarget): Pick<IndicatorAlertOn, 'subject' | 'against'> {
  const first = t.lines[0]!.key;
  if (t.over) return { subject: { price: true }, against: { line: first } };
  const line = (t.lines.find((l) => !l.histogram) ?? t.lines[0]!).key;
  return { subject: { line }, against: { value: Number((t.latest[line] ?? 0).toPrecision(6)) } };
}

/** Whether an indicator alert as drafted is one the core keeps (`parseAlerts`, the same rules): its sides as its condition takes them. */
export const indicatorDraftOk = (on: IndicatorAlertOn, condition: AlertCondition): boolean => parseAlerts([{ id: 'a1', indicator: on, condition, trigger: 'once' }], []) !== undefined;

/** Whether an alert can be edited: any but one on an indicator this version doesn't draw (its dialog has nothing to offer). */
export const alertEditable = (a: DrawingAlert): boolean => !a.indicator || indicatorDef(a.indicator.kind) !== undefined;
