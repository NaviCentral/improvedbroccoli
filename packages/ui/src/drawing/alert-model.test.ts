import type { Drawing, DrawingAlert } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { alertsStep, areaAt, lineAt, meets, nextAlertId, NO_ALERTS_STATE, type AlertsInput } from './alert-model';

const at = (time: number, price: number) => ({ time, price });
const hline: Drawing = { id: 'h', kind: 'horizontalLine', points: [at(600, 100)] };
const hray: Drawing = { id: 'y', kind: 'horizontalRay', points: [at(600, 100)] };
const trend: Drawing = { id: 't', kind: 'trendLine', points: [at(600, 100), at(1200, 160)] }; // up 0.1 a second
const rayBack: Drawing = { id: 'r', kind: 'ray', points: [at(1200, 100), at(600, 160)] }; // from 1200 back towards 600 and beyond
const rect: Drawing = { id: 'x', kind: 'rectangle', points: [at(600, 120), at(1200, 100)] };
const channel: Drawing = { id: 'c', kind: 'parallelChannel', points: [at(600, 100), at(1200, 160), at(900, 140)] }; // base at 900: 130, +10

describe("where an alert's line or area is at a time", () => {
  it('a price and a horizontal line always; a horizontal ray from its anchor; a trend line between its anchors; a ray from its first anchor its way', () => {
    expect([lineAt({ price: 42 }, 0), lineAt(hline, 0), lineAt(hray, 599), lineAt(hray, 600)]).toEqual([42, 100, null, 100]);
    expect([lineAt(trend, 599), lineAt(trend, 900), lineAt(trend, 1200), lineAt(trend, 1201)]).toEqual([null, 130, 160, null]);
    expect([lineAt(rayBack, 1201), lineAt(rayBack, 900), lineAt(rayBack, 0)]).toEqual([null, 130, 220]);
    expect([lineAt(rect, 900), lineAt({ ...hline, kind: 'verticalLine' }, 600)]).toEqual([null, null]);
  });

  it("a rectangle's prices within its span; a channel's between its lines within its base's span; nothing outside", () => {
    expect([areaAt(rect, 900), areaAt(rect, 1201)]).toEqual([{ low: 100, high: 120 }, null]);
    expect([areaAt(channel, 900), areaAt(channel, 600), areaAt(channel, 599), areaAt(hline, 900)]).toEqual([{ low: 130, high: 140 }, { low: 100, high: 110 }, null, null]);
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
  });

  it('greater than and less than: the price beyond the line now, wherever it was; nothing where the line is not', () => {
    expect([meets('greaterThan', { price: 50 }, at(0, 60), at(60, 51)), meets('greaterThan', { price: 50 }, at(0, 60), at(60, 50)), meets('lessThan', trend, at(0, 0), at(900, 129)), meets('lessThan', trend, at(0, 0), at(1300, 0))]).toEqual([true, false, true, false]);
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
