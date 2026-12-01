/**
 * The error-rate alarm (error-alarm.ts): which outcomes are failed order requests, and when the alarm is on. The gateway's use of it is in
 * gateway-alarm.test.ts.
 */
import { describe, expect, it } from 'vitest';
import type { CancelOutcome, CreateOutcome } from '../kalshi/orders';
import { ALARM_FAILURES, ALARM_WINDOW_MS, cancelFailed, createFailed, ErrorAlarm, createSharedErrorAlarm, SHARED_OFF_LINE, SHARED_ON_LINE } from './error-alarm';

const placed: CreateOutcome = { kind: 'placed', orderId: 'ORD1', fillCount: 0, remainingCount: 100, tsMs: 1 };
const refusedCreate = (status: number): CreateOutcome => ({ kind: 'refused', status, code: (status === 0 ? 'withdrawn' : 'invalid_order') as never });
const refusedCancel = (status: number): CancelOutcome => ({ kind: 'refused', status, code: (status === 0 ? 'withdrawn' : 'internal_error') as never });

describe('the constants', () => {
  it('are 5 failures within 60 s (KaDesk\'s decision 21 point 4)', () => {
    expect(ALARM_FAILURES).toBe(5);
    expect(ALARM_WINDOW_MS).toBe(60_000);
  });
});

describe('createFailed', () => {
  it('is false for a placed order', () => {
    expect(createFailed(placed)).toBe(false);
  });

  it.each([400, 401, 403, 404, 409, 429, 500, 503, 1])('is true for a refusal Kalshi answered (status %s)', (status) => {
    expect(createFailed(refusedCreate(status))).toBe(true);
  });

  it('is false for a refusal before anything was sent (status 0)', () => {
    expect(createFailed(refusedCreate(0))).toBe(false);
  });

  it('is true for an unknown outcome', () => {
    expect(createFailed({ kind: 'unknown' })).toBe(true);
  });
});

describe('cancelFailed', () => {
  it('is false for a canceled order', () => {
    expect(cancelFailed({ kind: 'canceled', reducedBy: 100 })).toBe(false);
  });

  it('is false for not-found (the order had ended, which is what a cancel wants)', () => {
    expect(cancelFailed({ kind: 'not-found' })).toBe(false);
  });

  it.each([400, 401, 403, 409, 429, 500, 503, 1])('is true for a refusal Kalshi answered (status %s)', (status) => {
    expect(cancelFailed(refusedCancel(status))).toBe(true);
  });

  it('is false for a refusal before anything was sent (status 0)', () => {
    expect(cancelFailed(refusedCancel(0))).toBe(false);
  });

  it('is true for an unknown outcome', () => {
    expect(cancelFailed({ kind: 'unknown' })).toBe(true);
  });
});

describe('ErrorAlarm', () => {
  /** An alarm on a clock the test sets. */
  function alarmAt() {
    const clock = { t: 0 };
    const alarm = new ErrorAlarm(() => clock.t);
    return { clock, alarm };
  }

  it('is off with no failures', () => {
    expect(alarmAt().alarm.on()).toBe(false);
  });

  it('is off with 4 failures and on with 5 within the window', () => {
    const { clock, alarm } = alarmAt();
    for (let i = 0; i < 4; i += 1) {
      clock.t = i * 1000;
      alarm.note();
      expect(alarm.on()).toBe(false);
    }
    clock.t = 4000;
    alarm.note();
    expect(alarm.on()).toBe(true);
  });

  it('is on at one ms less than the window since the oldest, and off once the oldest is exactly the window old', () => {
    const { clock, alarm } = alarmAt();
    clock.t = 10_000;
    for (let i = 0; i < 5; i += 1) alarm.note();
    clock.t = 10_000 + ALARM_WINDOW_MS - 1;
    expect(alarm.on()).toBe(true);
    clock.t = 10_000 + ALARM_WINDOW_MS;
    expect(alarm.on()).toBe(false);
    clock.t = 10_000 + ALARM_WINDOW_MS + 5_000;
    expect(alarm.on()).toBe(false);
  });

  it('goes off by the age of the oldest of the five, not the newest', () => {
    const { clock, alarm } = alarmAt();
    for (const t of [0, 10_000, 20_000, 30_000, 40_000]) {
      clock.t = t;
      alarm.note();
    }
    clock.t = 59_999;
    expect(alarm.on()).toBe(true);
    clock.t = 60_000;
    expect(alarm.on()).toBe(false);
  });

  it('keeps only the latest 5: 6 failures, the first aged out and the last 5 not, is on', () => {
    const { clock, alarm } = alarmAt();
    for (const t of [0, 20_000, 25_000, 30_000, 35_000, 40_000]) {
      clock.t = t;
      alarm.note();
    }
    clock.t = 70_000;
    // the first (at 0) is 70 s old, the oldest of the last five (20 s) is 50 s old
    expect(alarm.on()).toBe(true);
    clock.t = 80_000 - 1;
    expect(alarm.on()).toBe(true);
    clock.t = 80_000;
    expect(alarm.on()).toBe(false);
  });

  it('stays small whatever the rate: many failures keep the five latest', () => {
    const { clock, alarm } = alarmAt();
    for (let i = 0; i < 1000; i += 1) {
      clock.t = i;
      alarm.note();
    }
    // the five latest are 995..999: the oldest of them goes out of the window at 995 + 60 s
    clock.t = 995 + ALARM_WINDOW_MS - 1;
    expect(alarm.on()).toBe(true);
    clock.t = 995 + ALARM_WINDOW_MS;
    expect(alarm.on()).toBe(false);
  });

  it('turns on again when fresh failures replace the old ones', () => {
    const { clock, alarm } = alarmAt();
    for (let i = 0; i < 5; i += 1) alarm.note();
    clock.t = ALARM_WINDOW_MS;
    expect(alarm.on()).toBe(false);
    for (let i = 0; i < 4; i += 1) {
      alarm.note();
      expect(alarm.on()).toBe(false);
    }
    alarm.note();
    expect(alarm.on()).toBe(true);
  });

  it.each([['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY], ['-Infinity', Number.NEGATIVE_INFINITY]])(
    'keeps no time that is %s: 4 real failures plus one such time are still 4, so the alarm is off',
    (_name, bad) => {
      const { clock, alarm } = alarmAt();
      clock.t = 0;
      for (let i = 0; i < 4; i += 1) alarm.note();
      clock.t = bad;
      alarm.note();
      clock.t = 1000;
      expect(alarm.on()).toBe(false);
      // the real fifth makes it on: the bad time took no slot
      alarm.note();
      expect(alarm.on()).toBe(true);
    },
  );

  it('a time that is not a finite number does not push out a real one: 5 real failures stay on after bad ones', () => {
    const { clock, alarm } = alarmAt();
    clock.t = 0;
    for (let i = 0; i < 5; i += 1) alarm.note();
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      clock.t = bad;
      alarm.note();
    }
    clock.t = 1000;
    expect(alarm.on()).toBe(true);
    clock.t = ALARM_WINDOW_MS - 1;
    expect(alarm.on()).toBe(true);
    clock.t = ALARM_WINDOW_MS;
    expect(alarm.on()).toBe(false);
  });

  it.each([['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY], ['-Infinity', Number.NEGATIVE_INFINITY]])(
    'on() is true for a clock that gives %s, even with nothing held',
    (_name, bad) => {
      expect(new ErrorAlarm(() => bad).on()).toBe(true);
    },
  );

  it('on() is true for a clock that gives NaN while 5 failures are held, and is off again when the clock comes back past the window', () => {
    const { clock, alarm } = alarmAt();
    clock.t = 0;
    for (let i = 0; i < 5; i += 1) alarm.note();
    clock.t = 100_000;
    expect(alarm.on()).toBe(false);
    clock.t = Number.NaN;
    expect(alarm.on()).toBe(true);
    clock.t = 100_000;
    expect(alarm.on()).toBe(false);
  });

  it('keeps the time it tested, reading the clock once per failure: a clock that gives NaN at a second read changes nothing', () => {
    // each note gets a clock that gives 1000 at its first read and NaN at any read after it (the rest of the script is dropped after the note)
    let script: number[] = [];
    const alarm = new ErrorAlarm(() => (script.length > 0 ? (script.shift() as number) : 2000));
    for (let i = 0; i < 5; i += 1) {
      script = [1000, Number.NaN];
      alarm.note();
      script = [];
    }
    // the five kept times are 1000: at 2000 it is on, and at 1000 + the window it is off
    expect(alarm.on()).toBe(true);
    script = [1000 + ALARM_WINDOW_MS - 1];
    expect(alarm.on()).toBe(true);
    script = [1000 + ALARM_WINDOW_MS];
    expect(alarm.on()).toBe(false);
  });

  it('with a clock that stands still, 5 failures are on and stay on', () => {
    const alarm = new ErrorAlarm(() => 123);
    for (let i = 0; i < 4; i += 1) alarm.note();
    expect(alarm.on()).toBe(false);
    alarm.note();
    expect(alarm.on()).toBe(true);
    expect(alarm.on()).toBe(true);
  });
});

describe('the shared alarm (decision 44, 82a; decision 46)', () => {
  const build = (clock: { t: number | (() => number) }, logThrows = false) => {
    const lines: string[] = [];
    const alarm = createSharedErrorAlarm({
      now: () => (typeof clock.t === 'function' ? clock.t() : clock.t),
      log: (l) => {
        lines.push(l);
        if (logThrows) throw new Error('log');
      },
    });
    return { alarm, lines };
  };

  it('is on at 5 failures within 60 s, from any caller, and says the on line once, as the fifth turns it on', () => {
    const clock = { t: 0 };
    const x = build(clock);
    for (let i = 1; i <= 4; i += 1) {
      clock.t = i * 1000;
      x.alarm.note();
    }
    expect(x.alarm.on()).toBe(false);
    expect(x.lines).toEqual([]);
    clock.t = 5000;
    x.alarm.note();
    expect(x.lines).toEqual([SHARED_ON_LINE]);
    clock.t = 6000;
    x.alarm.note();
    expect(x.alarm.on()).toBe(true);
    expect(x.lines).toEqual([SHARED_ON_LINE]);
  });

  it('says the off line once, at the first look that finds it off, and the on line again when 5 fresh failures turn it on', () => {
    const clock = { t: 0 };
    const x = build(clock);
    for (let i = 1; i <= 5; i += 1) {
      clock.t = i * 1000;
      x.alarm.note();
    }
    clock.t = 1000 + 60_000;
    expect(x.alarm.on()).toBe(false);
    expect(x.alarm.on()).toBe(false);
    expect(x.lines).toEqual([SHARED_ON_LINE, SHARED_OFF_LINE]);
    for (let i = 1; i <= 5; i += 1) {
      clock.t = 100_000 + i * 1000;
      x.alarm.note();
    }
    expect(x.lines).toEqual([SHARED_ON_LINE, SHARED_OFF_LINE, SHARED_ON_LINE]);
  });

  it('a clock that throws: a note is lost and harms nothing, and a look counts as on', () => {
    const x = build({
      t: () => {
        throw new Error('clock');
      },
    });
    expect(() => x.alarm.note()).not.toThrow();
    expect(x.alarm.on()).toBe(true);
  });

  it('a log that throws harms nothing: the alarm still turns on and off', () => {
    const clock = { t: 0 };
    const x = build(clock, true);
    for (let i = 1; i <= 5; i += 1) {
      clock.t = i * 1000;
      expect(() => x.alarm.note()).not.toThrow();
    }
    expect(x.alarm.on()).toBe(true);
    clock.t = 1000 + 60_000;
    expect(x.alarm.on()).toBe(false);
  });
});
