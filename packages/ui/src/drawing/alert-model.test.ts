import { MAX_ALERTS, type Drawing, type DrawingAlert } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import type { ChartPoint } from '../chart/bar-grid';
import { alertAnswer, alertsStep, alertWords, areaAt, canFire, endsAt, lineAt, meets, nextAlertId, NO_ALERTS_STATE, readingsOf, restarted, stoppedAfter, viewedCondition, type AlertsInput, type AlertsState } from './alert-model';

const at = (time: number, price: number) => ({ time, price });
const hline: Drawing = { id: 'h', kind: 'horizontalLine', points: [at(600, 100)] };
const hray: Drawing = { id: 'y', kind: 'horizontalRay', points: [at(600, 100)] };
const trend: Drawing = { id: 't', kind: 'trendLine', points: [at(600, 100), at(1200, 160)] }; // up 0.1 a second
const rayBack: Drawing = { id: 'r', kind: 'ray', points: [at(1200, 100), at(600, 160)] }; // from 1200 back towards 600 and beyond
const rect: Drawing = { id: 'x', kind: 'rectangle', points: [at(600, 120), at(1200, 100)] };
const channel: Drawing = { id: 'c', kind: 'parallelChannel', points: [at(600, 100), at(1200, 160), at(900, 140)] }; // base at 900: 130, +10

describe("where an alert's line or area is at a time", () => {
  it('a price and a horizontal line always; a horizontal ray from its anchor; a trend line from its first anchor, on past its second; a ray from its first anchor its way, one drawn back read on to the right too', () => {
    expect([lineAt({ price: 42 }, 0), lineAt(hline, 0), lineAt(hray, 599), lineAt(hray, 600)]).toEqual([42, 100, null, 100]);
    expect([lineAt(trend, 599), lineAt(trend, 900), lineAt(trend, 1200), lineAt(trend, 1800)]).toEqual([null, 130, 160, 220]);
    expect([lineAt(rayBack, 1800), lineAt(rayBack, 900), lineAt(rayBack, 0)]).toEqual([40, 130, 220]);
    expect([lineAt({ ...rayBack, points: [at(600, 100), at(1200, 160)] }, 599), lineAt({ ...rayBack, points: [at(600, 100), at(1200, 160)] }, 1800)]).toEqual([null, 220]);
    expect([lineAt(rect, 900), lineAt({ ...hline, kind: 'verticalLine' }, 600)]).toEqual([null, null]);
  });

  it("a rectangle's prices within its span only; a channel's between its lines from its base's first anchor, on past its second; nothing outside", () => {
    expect([areaAt(rect, 900), areaAt(rect, 1201), areaAt(rect, 599)]).toEqual([{ low: 100, high: 120 }, null, null]);
    expect([areaAt(channel, 900), areaAt(channel, 600), areaAt(channel, 1800), areaAt(channel, 599), areaAt(hline, 900)]).toEqual([{ low: 130, high: 140 }, { low: 100, high: 110 }, { low: 220, high: 230 }, null, null]);
  });
});

describe('the conditions', () => {
  it('crossing up or down: from one side at the last reading to the other side, or onto the line, now; either for crossing', () => {
    expect([meets('crossingUp', hline, at(0, 99), at(60, 100)), meets('crossingUp', hline, at(0, 99), at(60, 101)), meets('crossingUp', hline, at(0, 100), at(60, 101)), meets('crossingUp', hline, at(0, 101), at(60, 99))]).toEqual([true, true, false, false]);
    expect([meets('crossingDown', hline, at(0, 101), at(60, 99)), meets('crossing', hline, at(0, 101), at(60, 99)), meets('crossing', hline, at(0, 99), at(60, 101)), meets('crossing', hline, at(0, 99), at(60, 99.5))]).toEqual([true, true, true, false]);
    // A trend line moves: 125 at 850 and 135 at 950; a price from 124 to 134 stays under it.
    expect([meets('crossingUp', trend, at(850, 124), at(950, 134)), meets('crossingUp', trend, at(850, 124), at(950, 136))]).toEqual([false, true]);
    // A move into a horizontal ray's time from before it isn't a crossing: there was no line to be below.
    expect(meets('crossingUp', hray, at(540, 90), at(600, 110))).toBe(false);
    // A trend line drawn over past bars alerts on its break past its second anchor: 190 at 1500 and 196 at 1560.
    expect([meets('crossingDown', trend, at(1500, 200), at(1560, 190)), meets('crossingDown', trend, at(1500, 200), at(1560, 197))]).toEqual([true, false]);
  });

  it('greater than and less than: the price beyond the line now, wherever it was; nothing where the line is not', () => {
    expect([meets('greaterThan', { price: 50 }, at(0, 60), at(60, 51)), meets('greaterThan', { price: 50 }, at(0, 60), at(60, 50)), meets('lessThan', trend, at(0, 0), at(900, 129)), meets('lessThan', trend, at(0, 0), at(500, 0))]).toEqual([true, false, true, false]);
  });

  it("entering and exiting: outside (or no area) at the last reading and inside now, or the other way; edges count as inside", () => {
    expect([meets('entering', rect, at(900, 125), at(960, 120)), meets('entering', rect, at(540, 110), at(600, 110)), meets('entering', rect, at(900, 110), at(960, 115))]).toEqual([true, true, false]);
    expect([meets('exiting', rect, at(900, 110), at(960, 99)), meets('exiting', rect, at(1140, 110), at(1260, 110)), meets('exiting', channel, at(900, 135), at(960, 150))]).toEqual([true, true, true]);
    expect([meets('entering', { price: 1 }, at(0, 0), at(60, 1)), meets('entering', hline, at(0, 0), at(60, 100))]).toEqual([false, false]);
  });
});

describe('a step of the alerts', () => {
  const crossUp: DrawingAlert = { id: 'a1', drawing: 'h', condition: 'crossingUp', trigger: 'once' };
  const above: DrawingAlert = { id: 'a2', price: 100, condition: 'greaterThan', trigger: 'perBar' };
  const atClose: DrawingAlert = { id: 'a3', drawing: 'h', condition: 'crossingUp', trigger: 'perBarClose' };
  const input = (latest: ReturnType<typeof at> | null, closed: ReturnType<typeof at> | null, alerts: DrawingAlert[] = [crossUp, above, atClose], key = 'KXA|1|yes'): AlertsInput => ({ key, alerts, drawings: [hline], latest, closed });
  const run = (steps: AlertsInput[]) => {
    let s = NO_ALERTS_STATE;
    return steps.map((i) => {
      const r = alertsStep(s, i);
      s = r.state;
      return r.fired.map((a) => a.id);
    });
  };

  it("fires nothing at the first reading, then the live ones as the price moves and the close one at a bar's close", () => {
    expect(run([input(at(60, 101), at(0, 101)), input(at(60, 102), at(0, 101))])).toEqual([[], ['a2']]);
    expect(run([input(at(60, 99), at(0, 98)), input(at(60, 101), at(0, 98)), input(at(120, 101.5), at(60, 101))])).toEqual([[], ['a1', 'a2'], ['a2', 'a3']]);
  });

  it('once per bar fires at most once in a bar, again in the next; once per bar close only when a bar closes anew', () => {
    expect(run([input(at(60, 99), at(0, 99)), input(at(60, 101), at(0, 99), [above]), input(at(60, 102), at(0, 99), [above]), input(at(120, 103), at(60, 102), [above])])).toEqual([[], ['a2'], [], ['a2']]);
    expect(run([input(at(60, 99), at(0, 99), [atClose]), input(at(60, 105), at(0, 99), [atClose]), input(at(120, 105), at(60, 101), [atClose]), input(at(120, 106), at(60, 101), [atClose])])).toEqual([[], [], ['a3'], []]);
  });

  it("never fires a stopped alert or one whose drawing is gone, and starts afresh when the chart's instrument, interval or view changes", () => {
    expect(run([input(at(60, 99), null, [{ ...crossUp, stopped: true }, { ...crossUp, id: 'a9', drawing: 'gone' }]), input(at(60, 101), null, [{ ...crossUp, stopped: true }, { ...crossUp, id: 'a9', drawing: 'gone' }])])).toEqual([[], []]);
    expect(run([input(at(60, 99), null, [crossUp]), input(at(60, 101), null, [crossUp], 'KXA|5|yes')])).toEqual([[], []]);
  });

  it('a new id is one more than the highest of the instrument\'s', () => {
    expect([nextAlertId([]), nextAlertId([crossUp, { ...above, id: 'a7' }, { ...atClose, id: 'x' }])]).toEqual(['a1', 'a8']);
  });
});

describe("an event market's NO view: alerts kept in the YES view's terms, set and said in the view's", () => {
  /** A one-minute bar at a time, its close as the chart shows it. */
  const bar = (time: number, close: number): ChartPoint => ({ time, candle: { open: close, high: close, low: close, close }, volume: 1 });
  const fmt = (p: number) => p.toFixed(0);

  it('a condition with a way is turned over in the NO view (up is down, greater is less), the same turn back; the others and the YES view as they are', () => {
    expect((['crossing', 'crossingUp', 'crossingDown', 'greaterThan', 'lessThan', 'entering', 'exiting'] as const).map((c) => viewedCondition(c, 'no'))).toEqual(['crossing', 'crossingDown', 'crossingUp', 'lessThan', 'greaterThan', 'entering', 'exiting']);
    expect([viewedCondition('crossingUp', 'yes'), viewedCondition(viewedCondition('greaterThan', 'no'), 'no')]).toEqual(['crossingUp', 'greaterThan']);
  });

  it('"Crossing up 31" set in the NO view, NO at 30: kept as YES crossing down 69, it fires as NO rises through 31 and not as it falls back, and reads in each view in its terms', () => {
    const made = alertAnswer([], { price: 31, condition: 'crossingUp', trigger: 'perBar', interrupt: false }, 'no', null);
    expect(made).toEqual({ list: [{ id: 'a1', price: 69, condition: 'crossingDown', trigger: 'perBar' }], id: 'a1' });
    const list = made === 'full' ? [] : made.list;
    let s: AlertsState = NO_ALERTS_STATE;
    const fired = [30, 32, 30].map((no, i) => {
      // Each reading in a bar of its own, so once per bar holds nothing back.
      const r = alertsStep(s, { key: 'KXE|1|no', alerts: list, drawings: [], ...readingsOf([bar(0, 30), bar(60 * (i + 1), no)], 1, 'no', 60) });
      s = r.state;
      return r.fired.map((a) => a.id);
    });
    expect(fired).toEqual([[], ['a1'], []]);
    expect([alertWords(list[0]!, [], 'no', fmt), alertWords(list[0]!, [], 'yes', fmt)]).toEqual(['Crossing up Price 31', 'Crossing down Price 69']);
    // A drawing's price as the chart's axis shows it, not to 4 decimals.
    const line: Drawing = { id: 'h', kind: 'horizontalLine', points: [at(600, 66.0326)] };
    expect(alertWords({ id: 'a2', drawing: 'h', condition: 'greaterThan', trigger: 'once' }, [line], 'no', (p) => p.toFixed(2))).toBe('Less than Horizontal line 33.97');
  });

  it("an answer on a drawing keeps the drawing and turns the way; an edit keeps its id and restarts it (not stopped); a new one past the most kept is 'full'", () => {
    const was: DrawingAlert = { id: 'a3', drawing: 'h', condition: 'crossing', trigger: 'once', stopped: true };
    expect(alertAnswer([was], { drawing: 'h', condition: 'greaterThan', trigger: 'perBarClose', interrupt: true }, 'no', 'a3')).toEqual({ list: [{ id: 'a3', drawing: 'h', condition: 'lessThan', trigger: 'perBarClose', interrupt: true }], id: 'a3' });
    expect(alertAnswer([was], { drawing: 'h', condition: 'crossing', trigger: 'once', interrupt: false }, 'yes', null)).toEqual({ list: [was, { id: 'a4', drawing: 'h', condition: 'crossing', trigger: 'once' }], id: 'a4' });
    const full = Array.from({ length: MAX_ALERTS }, (_, i) => ({ ...was, id: `a${i + 1}` }));
    expect(alertAnswer(full, { price: 1, condition: 'crossing', trigger: 'once', interrupt: false }, 'yes', null)).toBe('full');
    expect(alertAnswer(full, { price: 1, condition: 'crossing', trigger: 'once', interrupt: false }, 'yes', 'a2')).not.toBe('full');
  });
});

describe("the chart's readings, a stop, an alert that can't fire, a restart", () => {
  const bar = (time: number, close: number): ChartPoint => ({ time, candle: { open: close, high: close, low: close, close }, volume: 1 });

  it('the readings: the latest bar with a candle (a quiet slot passed over) and the last bar closed by the time given, in the YES terms', () => {
    const points: ChartPoint[] = [bar(0, 30), bar(60, 31), { time: 120, volume: 0 }];
    expect(readingsOf(points, 1, 'no', 120)).toEqual({ latest: { time: 60, price: 69 }, closed: { time: 60, price: 69 } });
    expect(readingsOf(points, 1, 'yes', 119)).toEqual({ latest: { time: 60, price: 31 }, closed: { time: 0, price: 30 } });
    expect(readingsOf([], 1, 'yes', 120)).toEqual({ latest: null, closed: null });
  });

  it('an only-once alert that fired is stopped; one that fires once per bar is not; nothing stopped is null', () => {
    const once: DrawingAlert = { id: 'a1', price: 1, condition: 'crossing', trigger: 'once' };
    const perBar: DrawingAlert = { id: 'a2', price: 1, condition: 'crossing', trigger: 'perBar' };
    expect(stoppedAfter([once, perBar], [once, perBar])).toEqual([{ ...once, stopped: true }, perBar]);
    expect(stoppedAfter([once, perBar], [perBar])).toBeNull();
  });

  it("a drawing's end for an alert: a rectangle's span's only, every line and a channel going on; an alert on an ended one can't fire", () => {
    expect([endsAt(rect), endsAt(trend), endsAt(channel), endsAt(rayBack), endsAt(hline), endsAt(hray)]).toEqual([1200, null, null, null, null, null]);
    const on = (drawing: string): DrawingAlert => ({ id: 'a1', drawing, condition: 'crossing', trigger: 'perBar' });
    const all = [trend, hline, rect];
    expect([canFire(on('x'), all, 1200), canFire(on('x'), all, 1260), canFire(on('x'), all, null), canFire(on('t'), all, 99_999), canFire(on('h'), all, 99_999)]).toEqual([true, false, true, true, true]);
    expect([canFire(on('gone'), all, null), canFire({ id: 'a2', price: 1, condition: 'crossing', trigger: 'once', stopped: true }, all, null), canFire({ id: 'a3', price: 1, condition: 'crossing', trigger: 'once' }, all, 99_999)]).toEqual([false, false, true]);
  });

  it('a restarted alert fires again in the bar it last fired in: an edit, or a new one on a removed one\'s id, starts afresh', () => {
    const above: DrawingAlert = { id: 'a1', price: 100, condition: 'greaterThan', trigger: 'perBar' };
    const step = (s: AlertsState, price: number) => alertsStep(s, { key: 'K', alerts: [above], drawings: [], latest: at(60, price), closed: null });
    const fired = step(step(NO_ALERTS_STATE, 99).state, 101);
    expect(fired.fired.map((a) => a.id)).toEqual(['a1']);
    expect(step(fired.state, 102).fired).toEqual([]);
    expect(step(restarted(fired.state, 'a1'), 102).fired.map((a) => a.id)).toEqual(['a1']);
    expect(restarted(fired.state, 'a9')).toBe(fired.state);
  });
});
