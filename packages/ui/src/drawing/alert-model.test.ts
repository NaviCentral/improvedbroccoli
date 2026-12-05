import { MAX_ALERTS, type Drawing, type DrawingAlert } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import type { ChartPoint } from '../chart/bar-grid';
import type { IndicatorAlertOn } from '@improvedbroccoli/protocol';
import { alertAnswer, alertEditable, alertReadWindows, alertsStep, alertWords, areaAt, canFire, endsAt, indicatorAlertsStep, indicatorDraftOk, indicatorRestarted, indicatorStart, indicatorTarget, mergedPoints, lineAt, meets, nextAlertId, NO_ALERTS_STATE, NO_INDICATOR_ALERTS_STATE, readingsOf, restarted, stoppedAfter, viewedCondition, type AlertsInput, type AlertsState, type IndicatorAlertsState } from './alert-model';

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

describe('alerts on an indicator (decision 58, 186a), on reference bars', () => {
  /** A one-minute bar at a time, its open, high, low and close all `close`. */
  const bar = (time: number, close: number): ChartPoint => ({ time, candle: { open: close, high: close, low: close, close }, volume: 1 });
  const bars = (...closes: number[]) => closes.map((c, i) => bar(i * 60, c));
  const sma3: Omit<IndicatorAlertOn, 'subject' | 'against'> = { kind: 'sma', params: { length: 3 }, interval: 1, view: 'yes' };
  const alertOn = (id: string, on: Partial<IndicatorAlertOn>, condition: DrawingAlert['condition'], trigger: DrawingAlert['trigger']): DrawingAlert => ({ id, indicator: { ...sma3, subject: { price: true }, against: { line: 'ma' }, ...on }, condition, trigger });
  /** Each reading's points, closed by its time: the alerts' ids fired at each. */
  const run = (alerts: DrawingAlert[], readings: [ChartPoint[], number][], view: 'yes' | 'no' = 'yes') => {
    let s: IndicatorAlertsState = NO_INDICATOR_ALERTS_STATE;
    return readings.map(([points, closedBySec]) => {
      const r = indicatorAlertsStep(s, { key: `K|1|${view}`, alerts, interval: 1, view, points, closedBySec });
      s = r.state;
      return r.fired.map((a) => a.id);
    });
  };

  it('the price crossing up its SMA 3 as it happens: nothing at the first reading, then once in the bar for once per bar', () => {
    // Closed 10, 10, 10; the bar forming at 180 at 9 (its SMA 9.67), then 12 (10.67, crossed), then 13 (in the same bar).
    const up = alertOn('a1', {}, 'crossingUp', 'perBar');
    expect(run([up], [[bars(10, 10, 10, 9), 180], [bars(10, 10, 10, 12), 180], [bars(10, 10, 10, 13), 180]])).toEqual([[], ['a1'], []]);
    // Falling back under it and up again in the next bar fires again.
    expect(run([up], [[bars(10, 10, 10, 9), 180], [bars(10, 10, 10, 12), 180], [bars(10, 10, 10, 12, 9), 240], [bars(10, 10, 10, 12, 14), 240]])).toEqual([[], ['a1'], [], ['a1']]);
  });

  it("its SMA 3 crossing up 11 at a bar's close: the bar closed against the one before, once, never on a bar still forming", () => {
    const atClose = alertOn('a2', { subject: { line: 'ma' }, against: { value: 11 } }, 'crossingUp', 'perBarClose');
    // SMA 10 at the bar of 120, 11 at the bar of 180 once it closes (at 240): it fires then, judged on that bar, not on the bar then
    // forming at 240 (at 1, its SMA 8, under 11).
    expect(run([atClose], [[bars(10, 10, 10, 13), 180], [bars(10, 10, 10, 13), 239], [bars(10, 10, 10, 13, 1), 240], [bars(10, 10, 10, 13, 1), 250]])).toEqual([[], [], ['a2'], []]);
  });

  it("the price exiting Bollinger's bands (3, 1) as it happens, and entering again", () => {
    const bands = { kind: 'bb', params: { length: 3, mult: 1 }, interval: 1 as const, view: 'yes' as const, subject: { price: true as const }, against: { lines: ['upper', 'lower'] as [string, string] } };
    const exiting: DrawingAlert = { id: 'a3', indicator: bands, condition: 'exiting', trigger: 'perBar' };
    const entering: DrawingAlert = { id: 'a4', indicator: bands, condition: 'entering', trigger: 'perBar' };
    // 10, 10, 10: the bands at 10, the price on them (inside); a forming 16 is above the upper band, outside; in the next bar, 13 between them.
    expect(run([exiting, entering], [[bars(10, 10, 10), 120], [bars(10, 10, 16), 120], [bars(10, 10, 16, 13), 180]])).toEqual([[], ['a3'], ['a4']]);
  });

  it("steps only its own interval's and view's, never a stopped one or one this version can't draw; a new one's first reading is where it is", () => {
    const up = alertOn('a1', {}, 'crossingUp', 'perBar');
    const others = [{ ...up, id: 'a5', indicator: { ...up.indicator!, interval: 5 as const } }, { ...up, id: 'a6', indicator: { ...up.indicator!, view: 'no' as const } }, { ...up, id: 'a7', stopped: true as const }, { ...up, id: 'a8', indicator: { ...up.indicator!, kind: 'later' } }, { ...up, id: 'a9', indicator: { ...up.indicator!, against: { line: 'nope' } } }];
    expect(run(others, [[bars(10, 10, 10, 9), 180], [bars(10, 10, 10, 12), 180]])).toEqual([[], []]);
    expect([canFire(others[3]!, [], null), canFire(others[4]!, [], null), canFire(up, [], null)]).toEqual([false, false, true]);
    // Added once the instrument was read: its first reading records it, its next can fire.
    let s = indicatorAlertsStep(NO_INDICATOR_ALERTS_STATE, { key: 'K|1|yes', alerts: [], interval: 1, view: 'yes', points: bars(10, 10, 10, 9), closedBySec: 180 }).state;
    const step = (closes: number[]) => {
      const r = indicatorAlertsStep(s, { key: 'K|1|yes', alerts: [up], interval: 1, view: 'yes', points: bars(...closes), closedBySec: 180 });
      s = r.state;
      return r.fired.map((a) => a.id);
    };
    expect([step([10, 10, 10, 12]), step([10, 10, 10, 9]), step([10, 10, 10, 12])]).toEqual([[], [], ['a1']]);
    // Restarted (edited) in the bar it fired in, it can fire again there.
    s = indicatorRestarted(s, 'a1');
    expect([step([10, 10, 10, 9]), step([10, 10, 10, 12])]).toEqual([[], ['a1']]);
  });

  it('in words, in its own terms; kept as asked, its way not turned over in the NO view', () => {
    const fmt = (p: number) => p.toFixed(2);
    expect(alertWords({ id: 'a1', indicator: { kind: 'rsi', params: { length: 14 }, interval: 5, view: 'yes', subject: { line: 'rsi' }, against: { value: 70 } }, condition: 'crossingUp', trigger: 'once' }, [], 'yes', fmt)).toBe('RSI 14: RSI crossing up 70 (5m)');
    expect(alertWords({ id: 'a2', indicator: { kind: 'bb', params: {}, interval: 60, view: 'no', subject: { price: true }, against: { lines: ['upper', 'lower'] } }, condition: 'entering', trigger: 'once' }, [], 'yes', fmt)).toBe('BB 20 2: Price entering Upper and Lower (1h, NO)');
    expect(alertWords({ id: 'a3', indicator: { ...sma3, subject: { line: 'ma' }, against: { value: 31 } }, condition: 'lessThan', trigger: 'once' }, [], 'no', fmt)).toBe('SMA 3: MA less than 31.00 (1m)');
    const on: IndicatorAlertOn = { ...sma3, view: 'no', subject: { price: true }, against: { line: 'ma' } };
    expect(alertAnswer([], { indicator: on, condition: 'crossingUp', trigger: 'once', interrupt: true }, 'no', null)).toEqual({ list: [{ id: 'a1', indicator: on, condition: 'crossingUp', trigger: 'once', interrupt: true }], id: 'a1' });
  });
});

describe("an indicator alert's dialog and reads (decision 58, 186a)", () => {
  const bar = (time: number, close: number): ChartPoint => ({ time, candle: { open: close, high: close, low: close, close }, volume: 1 });

  it("the dialog's target: the name with the interval (and NO), the lines, the latest values; its start over the price or in a pane", () => {
    const points = [10, 11, 12, 13].map((c, i) => bar(i * 60, c));
    const sma = indicatorTarget({ kind: 'sma', params: { length: 3 }, interval: 5, view: 'no' }, points)!;
    expect(sma).toMatchObject({ name: 'SMA 3 (5m, NO)', lines: [{ key: 'ma', label: 'MA', histogram: false }], over: true, units: 'price', latest: { ma: 12 }, price: 13 });
    expect(indicatorStart(sma)).toEqual({ subject: { price: true }, against: { line: 'ma' } });
    // MACD: its histogram comes first; the start watches its MACD line, against its latest (none from no bars: 0).
    const macd = indicatorTarget({ kind: 'macd', params: {}, interval: 1, view: 'yes' }, [])!;
    expect([macd.on.params, macd.name, macd.over, macd.price]).toEqual([{ fast: 12, slow: 26, signal: 9 }, 'MACD 12 26 9 (1m)', false, null]);
    expect(indicatorStart(macd)).toEqual({ subject: { line: 'macd' }, against: { value: 0 } });
    expect(indicatorTarget({ kind: 'later', params: {}, interval: 1, view: 'yes' }, points)).toBeNull();
  });

  it("a draft is OK only as the core keeps it; an alert on a kind this version lacks can't be edited", () => {
    const on: IndicatorAlertOn = { kind: 'rsi', params: { length: 14 }, interval: 5, view: 'yes', subject: { line: 'rsi' }, against: { value: 70 } };
    expect([indicatorDraftOk(on, 'crossingUp'), indicatorDraftOk({ ...on, against: { value: Number.NaN } }, 'crossingUp'), indicatorDraftOk({ ...on, against: { line: 'rsi' } }, 'crossing'), indicatorDraftOk(on, 'entering')]).toEqual([true, false, false, false]);
    expect([alertEditable({ id: 'a1', indicator: on, condition: 'crossing', trigger: 'once' }), alertEditable({ id: 'a1', indicator: { ...on, kind: 'later' }, condition: 'crossing', trigger: 'once' }), alertEditable({ id: 'a1', price: 1, condition: 'crossing', trigger: 'once' })]).toEqual([true, false, true]);
  });

  it('the latest bars read over what is held: a bar read again replaces the one held, those before the lookback let go', () => {
    const held = [bar(0, 1), bar(60, 2), bar(120, 3)];
    expect(mergedPoints(held, [bar(120, 4), bar(180, 5)], 0).map((p) => [p.time, p.candle?.close])).toEqual([[0, 1], [60, 2], [120, 4], [180, 5]]);
    expect(mergedPoints(held, [bar(120, 4), bar(180, 5)], 120).map((p) => p.time)).toEqual([120, 180]);
    expect(mergedPoints(held, [], 0)).toEqual(held);
  });

  it("the read asks for everything held (back to New York's midnight at least) when nothing is held or it ends before the latest bars, else the latest three", () => {
    const now = Date.parse('2026-12-04T15:00:30Z') / 1000;
    const midnight = Date.parse('2026-12-04T05:00:00Z') / 1000; // further back than 400 one-minute bars
    expect(alertReadWindows(1, now, [])).toEqual({ windows: [{ fromTs: midnight, toTs: Math.floor(now) }], full: true });
    expect(alertReadWindows(1, now, [bar(Math.floor(now) - 60, 1)])).toEqual({ windows: [{ fromTs: Math.floor(now) - 180, toTs: Math.floor(now) }], full: false });
    expect(alertReadWindows(1, now, [bar(Math.floor(now) - 300, 1)]).full).toBe(true); // asleep for minutes
    // At 5m, 400 bars reach back further than the day's start.
    expect(alertReadWindows(5, now, []).windows).toEqual([{ fromTs: Math.floor(now) - 400 * 300, toTs: Math.floor(now) }]);
    // Late in New York's day, 1m's day is more than one read may span (1,000 bars): two pieces, oldest first, joined end to start.
    const late = Date.parse('2026-12-05T04:30:00Z') / 1000;
    expect(alertReadWindows(1, late, []).windows).toEqual([{ fromTs: midnight, toTs: midnight + 60_000 }, { fromTs: midnight + 60_000, toTs: late }]);
  });

  it("two sources of an interval's bars (the chart's, the hook's reads) are keyed apart: a change of source starts afresh, their difference on a bar no move", () => {
    const up: DrawingAlert = { id: 'a1', indicator: { kind: 'sma', params: { length: 3 }, interval: 1, view: 'yes', subject: { price: true }, against: { line: 'ma' } }, condition: 'crossingUp', trigger: 'perBar' };
    const points = (last: number) => [10, 10, 10, last].map((c, i) => bar(i * 60, c));
    const chart = indicatorAlertsStep(NO_INDICATOR_ALERTS_STATE, { key: 'K|chart|1|yes', alerts: [up], interval: 1, view: 'yes', points: points(9), closedBySec: 180 });
    // The hook's read of the same bar a moment later has it above its average: under its own key, a first reading.
    const read = indicatorAlertsStep(chart.state, { key: 'K|read|1|yes', alerts: [up], interval: 1, view: 'yes', points: points(12), closedBySec: 180 });
    expect(read.fired).toEqual([]);
  });
});

