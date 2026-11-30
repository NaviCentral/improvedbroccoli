import { describe, expect, it, vi } from 'vitest';
import { ClockOffset, MAX_ROUND_TRIP_MS, measuring, REPORT_STEP_MS, RETELL_MS, SAMPLES } from './clock-offset';

const DATE = 'Thu, 19 Nov 2026 12:00:00 GMT';
const BASE = Date.parse(DATE); // Kalshi's header second, in ms

/** Gives `clock` one sample of exactly `value` ms: a zero-length request whose midpoint is `BASE + 500 - value`. */
function give(clock: ClockOffset, value: number): void {
  const at = BASE + 500 - value;
  clock.observe(DATE, at, at);
}

describe('ClockOffset.observe', () => {
  it("takes one sample: Kalshi's second plus 500 ms, less the request's midpoint", () => {
    const clock = new ClockOffset();
    // Sent 300 ms and answered 100 ms before the header's second: the midpoint is 200 ms before it.
    clock.observe(DATE, BASE - 300, BASE - 100);
    expect(clock.offsetMs()).toBe(700); // BASE + 500 - (BASE - 200)
  });

  it('is positive when the PC is behind Kalshi and negative when it is ahead', () => {
    const behind = new ClockOffset();
    behind.observe(DATE, BASE - 5_000, BASE - 5_000);
    expect(behind.offsetMs()).toBe(5_500);
    const ahead = new ClockOffset();
    ahead.observe(DATE, BASE + 5_000, BASE + 5_000);
    expect(ahead.offsetMs()).toBe(-4_500);
  });

  it.each<[string, unknown]>([
    ['absent', undefined],
    ['null', null],
    ['empty', ''],
    ['unparsable', 'not a date'],
    ['a number', BASE],
    ['an object', {}],
    ['a Date', new Date(BASE)],
    ['a list', [DATE]],
  ])('gives no sample for a header that is %s', (_name, header) => {
    const clock = new ClockOffset();
    clock.observe(header as never, BASE, BASE);
    expect(clock.offsetMs()).toBeUndefined();
  });

  it.each<[string, string]>([
    ['the form Kalshi sends', 'Thu, 19 Nov 2026 12:00:00 GMT'],
    ['another day and month', 'Sun, 01 Jan 2023 00:00:00 GMT'],
    ['a day and month at the end of their names', 'Wed, 30 Dec 2026 23:59:59 GMT'],
  ])('takes the HTTP date form: %s', (_name, header) => {
    const clock = new ClockOffset();
    clock.observe(header, Date.parse(header), Date.parse(header));
    expect(clock.offsetMs()).toBe(500);
  });

  it.each<[string, string]>([
    ['no GMT', 'Thu, 19 Nov 2026 12:00:00'],
    ['UTC in place of GMT', 'Thu, 19 Nov 2026 12:00:00 UTC'],
    ['a numeric zone', 'Thu, 19 Nov 2026 12:00:00 +0000'],
    ['a lower case gmt', 'Thu, 19 Nov 2026 12:00:00 gmt'],
    ['an ISO date', '2026-11-19T12:00:00Z'],
    ['an ISO date with milliseconds', '2026-11-19T12:00:00.000Z'],
    ['a bare number of seconds', String(BASE / 1000)],
    ['a bare number of milliseconds', String(BASE)],
    ['a wrong weekday name', 'Thur, 19 Nov 2026 12:00:00 GMT'],
    ['a weekday written out', 'Thursday, 19 Nov 2026 12:00:00 GMT'],
    ['a lower case weekday', 'thu, 19 Nov 2026 12:00:00 GMT'],
    ['no weekday', '19 Nov 2026 12:00:00 GMT'],
    ['a wrong month name', 'Thu, 19 Nove 2026 12:00:00 GMT'],
    ['a month written out', 'Thu, 19 November 2026 12:00:00 GMT'],
    ['a one-digit day', 'Thu, 9 Nov 2026 12:00:00 GMT'],
    ['a two-digit year', 'Thu, 19 Nov 26 12:00:00 GMT'],
    ['no seconds', 'Thu, 19 Nov 2026 12:00 GMT'],
    ['a leading space', ' Thu, 19 Nov 2026 12:00:00 GMT'],
    ['a trailing space', 'Thu, 19 Nov 2026 12:00:00 GMT '],
    ['a second date after it', 'Thu, 19 Nov 2026 12:00:00 GMT, Thu, 19 Nov 2026 12:00:00 GMT'],
    ['a day that does not exist', 'Thu, 32 Nov 2026 12:00:00 GMT'],
    ['the RFC 850 form', 'Thursday, 19-Nov-26 12:00:00 GMT'],
    ['the asctime form', 'Thu Nov 19 12:00:00 2026'],
  ])('gives no sample for a header that is %s', (_name, header) => {
    const clock = new ClockOffset();
    clock.observe(header, BASE, BASE);
    expect(clock.offsetMs()).toBeUndefined();
  });

  it('takes the 2000 ms limit as it is', () => {
    expect(MAX_ROUND_TRIP_MS).toBe(2_000);
    const clock = new ClockOffset();
    clock.observe(DATE, BASE - 2_000, BASE); // exactly 2000 ms: a sample, its midpoint 1000 ms before the header's second
    expect(clock.offsetMs()).toBe(1_500);
    const over = new ClockOffset();
    over.observe(DATE, BASE - 2_001, BASE);
    expect(over.offsetMs()).toBeUndefined();
    const under = new ClockOffset();
    under.observe(DATE, BASE - 1_999, BASE);
    expect(under.offsetMs()).toBe(1_499.5);
  });

  it(`gives a sample for a round trip of exactly ${MAX_ROUND_TRIP_MS} ms and none for one ms more`, () => {
    const exact = new ClockOffset();
    exact.observe(DATE, BASE - MAX_ROUND_TRIP_MS, BASE);
    expect(exact.offsetMs()).toBe(BASE + 500 - (BASE - MAX_ROUND_TRIP_MS / 2));
    const over = new ClockOffset();
    over.observe(DATE, BASE - MAX_ROUND_TRIP_MS - 1, BASE);
    expect(over.offsetMs()).toBeUndefined();
  });

  it('gives a sample for a zero-length round trip and none when the times run backwards', () => {
    const zero = new ClockOffset();
    zero.observe(DATE, BASE, BASE);
    expect(zero.offsetMs()).toBe(500);
    const back = new ClockOffset();
    back.observe(DATE, BASE, BASE - 1);
    expect(back.offsetMs()).toBeUndefined();
  });

  it.each<[string, number, number]>([
    ['a NaN send time', NaN, BASE],
    ['a NaN receive time', BASE, NaN],
    ['an infinite send time', -Infinity, BASE],
    ['an infinite receive time', BASE, Infinity],
    ['two infinite times', Infinity, Infinity],
  ])('gives no sample for %s', (_name, sent, received) => {
    const clock = new ClockOffset();
    clock.observe(DATE, sent, received);
    expect(clock.offsetMs()).toBeUndefined();
  });

  it('keeps the earlier samples when a later answer gives none', () => {
    const clock = new ClockOffset();
    give(clock, 400);
    clock.observe('garbage', BASE, BASE);
    clock.observe(DATE, BASE, BASE - 1);
    expect(clock.offsetMs()).toBe(400);
  });

  it('counts only the last SAMPLES samples: the oldest is dropped', () => {
    expect(SAMPLES).toBe(7);
    const clock = new ClockOffset();
    give(clock, 10_000); // the oldest, wild
    for (const v of [100, 200, 300, 400, 500, 600, 700]) give(clock, v);
    // Seven are kept: 100..700, median 400. With the wild one counted (eight) it would be (400 + 500) / 2 = 450.
    expect(clock.offsetMs()).toBe(400);
    give(clock, 800); // drops 100: 200..800, median 500
    expect(clock.offsetMs()).toBe(500);
  });
});

describe('ClockOffset.offsetMs reading between samples', () => {
  // Mutation: sorting `this.samples` in place in offsetMs leaves the stored samples in value order after a read, so the next observe's `shift()`
  // drops the smallest sample (100), not the oldest (700): the median would be 500 (200..800) instead of 400 (100, 200, 300, 400, 500, 600, 800).
  it('drops the oldest sample, not the smallest, after a read', () => {
    const clock = new ClockOffset();
    for (const v of [700, 100, 200, 300, 400, 500, 600]) give(clock, v); // SAMPLES of them, the oldest the largest
    expect(clock.offsetMs()).toBe(400); // a read, which must not reorder what is stored
    give(clock, 800); // the eighth: the oldest (700) goes
    expect(clock.offsetMs()).toBe(400); // the last seven in arrival order: 100, 200, 300, 400, 500, 600, 800
  });
});

describe('ClockOffset.offsetMs', () => {
  it('is undefined before any sample', () => {
    expect(new ClockOffset().offsetMs()).toBeUndefined();
  });

  it('is the median for an odd count, whatever the order the samples came in', () => {
    const clock = new ClockOffset();
    for (const v of [300, 100, 200]) give(clock, v);
    expect(clock.offsetMs()).toBe(200);
  });

  it('is the mean of the two middle ones for an even count', () => {
    const clock = new ClockOffset();
    give(clock, 100);
    expect(clock.offsetMs()).toBe(100);
    give(clock, 300);
    expect(clock.offsetMs()).toBe(200);
    give(clock, 900);
    give(clock, 500);
    expect(clock.offsetMs()).toBe(400); // 100, 300, 500, 900: (300 + 500) / 2
  });

  it('is not moved by one wild sample', () => {
    const clock = new ClockOffset();
    for (const v of [100, 110, 90, 105]) give(clock, v);
    const before = clock.offsetMs();
    give(clock, 3_600_000);
    expect(before).toBe(102.5);
    expect(clock.offsetMs()).toBe(105);
    give(clock, -3_600_000);
    expect(clock.offsetMs()).toBe(102.5);
  });

  it('sorts numerically, not as text', () => {
    const clock = new ClockOffset();
    for (const v of [9, 10, 100]) give(clock, v);
    expect(clock.offsetMs()).toBe(10);
  });

  it('does not change the samples when read', () => {
    const clock = new ClockOffset();
    for (const v of [300, 100, 200]) give(clock, v);
    clock.offsetMs();
    give(clock, 400); // the oldest (300) is still the oldest
    for (const v of [500, 600, 700, 800]) give(clock, v); // seven kept after the 8th: drops 300
    expect(clock.offsetMs()).toBe(500); // 100, 200, 400, 500, 600, 700, 800
  });
});

describe('ClockOffset.kalshiNow', () => {
  it('is undefined before a sample', () => {
    expect(new ClockOffset(() => 10_000).kalshiNow()).toBeUndefined();
  });

  it("is the injected PC clock plus the offset, read each time", () => {
    let pc = 10_000;
    const clock = new ClockOffset(() => pc);
    give(clock, 700);
    expect(clock.kalshiNow()).toBe(10_700);
    pc = 20_000;
    expect(clock.kalshiNow()).toBe(20_700);
    give(clock, -300); // 700 and -300: the mean is 200
    expect(clock.kalshiNow()).toBe(20_200);
  });

  it('defaults to the real clock', () => {
    const clock = new ClockOffset();
    give(clock, 1_000);
    const t = clock.kalshiNow()!;
    expect(Math.abs(t - (Date.now() + 1_000))).toBeLessThan(1_000);
  });
});

describe('ClockOffset.signNow', () => {
  it("is the PC's time before a sample, read each time, and Kalshi's (the PC's plus the offset) after", () => {
    let pc = 10_000;
    const clock = new ClockOffset(() => pc);
    expect(clock.signNow()).toBe(10_000);
    pc = 12_345;
    expect(clock.signNow()).toBe(12_345);
    give(clock, 700);
    expect(clock.signNow()).toBe(13_045);
    pc = 20_000;
    expect(clock.signNow()).toBe(20_700);
    expect(clock.signNow()).toBe(clock.kalshiNow());
  });

  it("is the PC's real time by default before a sample", () => {
    expect(Math.abs(new ClockOffset().signNow() - Date.now())).toBeLessThan(1_000);
  });

  it('is below the PC by the offset when the PC is ahead of Kalshi', () => {
    const clock = new ClockOffset(() => 50_000);
    give(clock, -4_000);
    expect(clock.signNow()).toBe(46_000);
  });

  it('is a whole number when the offset is fractional: a sample sent at 1000 and received at 1001 gives .5, rounded half up, not down', () => {
    const clock = new ClockOffset(() => 10_000);
    // A sample whose request midpoint is half a millisecond before the header's second: the offset is 500.5.
    clock.observe(DATE, BASE - 1, BASE);
    expect(clock.offsetMs()).toBe(500.5);
    expect(clock.kalshiNow()).toBe(10_500.5);
    expect(clock.signNow()).toBe(10_501); // Math.round(10500.5); Math.floor would give 10500
    const sent = new ClockOffset(() => 10_000);
    sent.observe('Thu, 01 Jan 1970 00:00:01 GMT', 1_000, 1_001); // header at 1000 ms, +500, less the midpoint 1000.5: 499.5
    expect(sent.offsetMs()).toBe(499.5);
    expect(sent.signNow()).toBe(10_500); // Math.round(10499.5); Math.floor would give 10499
  });

  it('rounds an offset that is a quarter of a millisecond to the nearest millisecond', () => {
    const down = new ClockOffset(() => 10_000);
    give(down, 100.5);
    give(down, 100); // the mean of 100 and 100.5
    expect(down.offsetMs()).toBe(100.25);
    expect(down.signNow()).toBe(10_100); // 10100.25
    const up = new ClockOffset(() => 10_000);
    give(up, 100.5);
    give(up, 101);
    expect(up.offsetMs()).toBe(100.75);
    expect(up.signNow()).toBe(10_101); // 10100.75: floor would give 10100
  });

  it('is a whole number when the PC clock itself is fractional, before and after a sample', () => {
    let pc = 10_000.4;
    const clock = new ClockOffset(() => pc);
    expect(clock.signNow()).toBe(10_000);
    pc = 10_000.6;
    expect(clock.signNow()).toBe(10_001);
    give(clock, 700);
    expect(Number.isInteger(clock.signNow())).toBe(true);
    expect(clock.signNow()).toBe(10_701);
  });
});

describe('ClockOffset.onMove', () => {
  const recorder = () => {
    const told: number[] = [];
    return { told, listener: (offset: number): void => void told.push(offset) };
  };

  it('is told the offset on the first sample, and not before there is one', () => {
    const clock = new ClockOffset();
    const r = recorder();
    clock.onMove(r.listener);
    expect(r.told).toEqual([]);
    clock.observe('garbage', BASE, BASE); // no sample
    expect(r.told).toEqual([]);
    give(clock, 700);
    expect(r.told).toEqual([700]);
  });

  it('is not told again while the offset moves less than REPORT_STEP_MS from the last figure told', () => {
    expect(REPORT_STEP_MS).toBe(250);
    const clock = new ClockOffset();
    const r = recorder();
    clock.onMove(r.listener);
    give(clock, 1_000);
    give(clock, 1_499); // median 1249.5: 249.5 away
    expect(clock.offsetMs()).toBe(1_249.5);
    expect(r.told).toEqual([1_000]);
    give(clock, 1_000); // another sample at the told figure
    expect(r.told).toEqual([1_000]);
  });

  it('measures the move from the last figure told, not from the last sample', () => {
    const clock = new ClockOffset();
    const r = recorder();
    clock.onMove(r.listener);
    give(clock, 1_000);
    give(clock, 1_200); // median 1100: 100 away
    give(clock, 1_400); // median 1200: 200 away
    expect(r.told).toEqual([1_000]);
    give(clock, 1_600); // median 1300: 300 away
    expect(r.told).toEqual([1_000, 1_300]);
  });

  it('is told again at exactly REPORT_STEP_MS upward', () => {
    const clock = new ClockOffset();
    const r = recorder();
    clock.onMove(r.listener);
    give(clock, 1_000);
    give(clock, 1_500); // median 1250: exactly 250 away
    expect(r.told).toEqual([1_000, 1_250]);
  });

  it('is told again at exactly REPORT_STEP_MS downward, and not for one half millisecond less', () => {
    const exact = new ClockOffset();
    const a = recorder();
    exact.onMove(a.listener);
    give(exact, 1_000);
    give(exact, 500); // median 750: exactly 250 away
    expect(a.told).toEqual([1_000, 750]);
    const short = new ClockOffset();
    const b = recorder();
    short.onMove(b.listener);
    give(short, 1_000);
    give(short, 501); // median 750.5: 249.5 away
    expect(b.told).toEqual([1_000]);
  });

  it('is told again for a move beyond REPORT_STEP_MS, either direction', () => {
    const up = new ClockOffset();
    const a = recorder();
    up.onMove(a.listener);
    give(up, 1_000);
    give(up, 2_000); // median 1500
    expect(a.told).toEqual([1_000, 1_500]);
    const down = new ClockOffset();
    const b = recorder();
    down.onMove(b.listener);
    give(down, 1_000);
    give(down, -1_000); // median 0
    expect(b.told).toEqual([1_000, 0]);
  });

  it('is told at once, with the offset, when registered after samples exist', () => {
    const clock = new ClockOffset();
    give(clock, 700);
    const r = recorder();
    clock.onMove(r.listener);
    expect(r.told).toEqual([700]);
  });

  it('is not called at registration when there are no samples yet', () => {
    const clock = new ClockOffset();
    const listener = vi.fn();
    clock.onMove(listener);
    expect(listener).not.toHaveBeenCalled();
  });

  it('starts a new listener from nothing told, and the old one hears no more', () => {
    const clock = new ClockOffset();
    const first = recorder();
    clock.onMove(first.listener);
    give(clock, 700);
    expect(first.told).toEqual([700]);
    const second = recorder();
    clock.onMove(second.listener);
    expect(second.told).toEqual([700]); // told the same figure again: nothing was told to it before
    give(clock, 2_700); // median 1700
    expect(second.told).toEqual([700, 1_700]);
    expect(first.told).toEqual([700]);
  });

  it('harms nothing when the listener throws: the sample is kept, and it is told again on the next move', () => {
    const clock = new ClockOffset();
    const calls: number[] = [];
    clock.onMove((offset) => {
      calls.push(offset);
      throw new Error('listener');
    });
    expect(() => give(clock, 1_000)).not.toThrow();
    expect(clock.offsetMs()).toBe(1_000);
    expect(calls).toEqual([1_000]);
    expect(() => give(clock, 1_000)).not.toThrow(); // no move: not told
    expect(calls).toEqual([1_000]);
    expect(() => give(clock, 3_000)).not.toThrow(); // samples 1000, 1000, 3000: the median is still 1000
    expect(calls).toEqual([1_000]);
    expect(() => give(clock, 3_000)).not.toThrow(); // 1000, 1000, 3000, 3000: median 2000, 1000 away
    expect(clock.offsetMs()).toBe(2_000);
    expect(calls).toEqual([1_000, 2_000]);
  });

  it('does not throw at registration when the listener throws, and keeps the samples', () => {
    const clock = new ClockOffset();
    give(clock, 700);
    expect(() =>
      clock.onMove(() => {
        throw new Error('listener');
      }),
    ).not.toThrow();
    expect(clock.offsetMs()).toBe(700);
  });

  it('calls nothing when no listener is registered, and takes samples as ever', () => {
    const clock = new ClockOffset();
    expect(() => give(clock, 1_000)).not.toThrow();
    expect(() => give(clock, 5_000)).not.toThrow();
    expect(clock.offsetMs()).toBe(3_000);
    const listener = vi.fn();
    clock.onMove(listener); // only now, and told just the current figure, once
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(3_000);
  });

  describe('the re-tell after RETELL_MS', () => {
    const T0 = 1_000_000;
    /** A clock on a PC clock the test moves, with a listener told once at T0. */
    const toldOnce = () => {
      let pc = T0;
      const clock = new ClockOffset(() => pc);
      const r = recorder();
      clock.onMove(r.listener);
      give(clock, 1_000);
      expect(r.told).toEqual([1_000]);
      return { clock, r, at: (t: number): void => void (pc = t) };
    };

    it('is a minute', () => {
      expect(RETELL_MS).toBe(60_000);
    });

    it('does not tell again for a sample that moves nothing 59 999 ms after the tell, and does at exactly 60 000 ms, with the same figure', () => {
      const { clock, r, at } = toldOnce();
      at(T0 + 59_999);
      give(clock, 1_000);
      expect(r.told).toEqual([1_000]);
      at(T0 + 60_000);
      give(clock, 1_000);
      expect(r.told).toEqual([1_000, 1_000]);
    });

    it('tells again for a later sample too, not only one at exactly 60 000 ms', () => {
      const { clock, r, at } = toldOnce();
      at(T0 + 600_000);
      give(clock, 1_000);
      expect(r.told).toEqual([1_000, 1_000]);
    });

    it('starts the next quiet minute from the re-tell, not from the first tell', () => {
      const { clock, r, at } = toldOnce();
      at(T0 + 60_000);
      give(clock, 1_000);
      expect(r.told).toEqual([1_000, 1_000]);
      at(T0 + 60_001); // more than a minute from the first tell, a moment from the re-tell
      give(clock, 1_000);
      at(T0 + 119_999); // 59 999 ms after the re-tell
      give(clock, 1_000);
      expect(r.told).toEqual([1_000, 1_000]);
      at(T0 + 120_000); // exactly a minute after the re-tell
      give(clock, 1_000);
      expect(r.told).toEqual([1_000, 1_000, 1_000]);
    });

    it('tells a move of REPORT_STEP_MS at once, whatever the time, and the next minute runs from that tell', () => {
      const { clock, r, at } = toldOnce();
      at(T0 + 10);
      give(clock, 1_500); // median 1250: exactly 250 away
      expect(r.told).toEqual([1_000, 1_250]);
      at(T0 + 59_999); // a minute has not passed since the first tell (nor the second)
      give(clock, 1_250);
      expect(r.told).toEqual([1_000, 1_250]);
      at(T0 + 10 + 59_999);
      give(clock, 1_250);
      expect(r.told).toEqual([1_000, 1_250]);
      at(T0 + 10 + 60_000);
      give(clock, 1_250);
      expect(r.told.length).toBe(3);
      expect(r.told[2]).toBe(clock.offsetMs());
    });

    it('is not told again by samples while the PC clock does not move', () => {
      const { clock, r } = toldOnce();
      for (let i = 0; i < 50; i++) give(clock, 1_000);
      expect(r.told).toEqual([1_000]);
    });

    it('is not told on its own with no sample: the minute is only noticed at the next sample', () => {
      const { r, at } = toldOnce();
      at(T0 + 10 * RETELL_MS);
      expect(r.told).toEqual([1_000]);
    });
  });
});

describe('measuring', () => {
  /** An answer whose headers give `date` for the name `date` and nothing else. */
  const answer = (date: string | null) => ({ status: 200, headers: { get: (name: string) => (name === 'date' ? date : null) } });
  const ticks = (...times: number[]) => {
    const rest = [...times];
    return () => rest.shift() ?? NaN;
  };

  it('passes the arguments and the answer through unchanged', async () => {
    const res = answer(DATE);
    const inner = vi.fn(async (_a: string, _b: { n: number }) => res);
    const clock = new ClockOffset();
    const wrapped = measuring(inner, clock, ticks(BASE - 300, BASE - 100));
    const init = { n: 1 };
    const got = await wrapped('/x', init);
    expect(got).toBe(res);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner.mock.calls[0]![0]).toBe('/x');
    expect(inner.mock.calls[0]![1]).toBe(init);
  });

  it("observes the answer's date header with the send and receive times from pcNow", async () => {
    const clock = new ClockOffset();
    const observe = vi.spyOn(clock, 'observe');
    const get = vi.fn((name: string) => (name === 'date' ? DATE : null));
    const wrapped = measuring(async () => ({ headers: { get } }), clock, ticks(BASE - 300, BASE - 100));
    await wrapped();
    expect(get).toHaveBeenCalledWith('date');
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledWith(DATE, BASE - 300, BASE - 100);
    expect(clock.offsetMs()).toBe(700);
  });

  it('takes the send time before the request goes out and the receive time after the answer comes', async () => {
    const order: string[] = [];
    const clock = new ClockOffset();
    const wrapped = measuring(
      async () => {
        order.push('fetch');
        return answer(DATE);
      },
      clock,
      () => (order.push('now'), BASE),
    );
    await wrapped();
    expect(order).toEqual(['now', 'fetch', 'now']);
  });

  it('measures an answer of any status', async () => {
    const clock = new ClockOffset();
    const wrapped = measuring(async () => ({ status: 429, ok: false, headers: { get: (name: string) => (name === 'date' ? DATE : null) } }), clock, ticks(BASE, BASE));
    expect((await wrapped()).status).toBe(429);
    expect(clock.offsetMs()).toBe(500);
  });

  it('reads a real Response header', async () => {
    const clock = new ClockOffset();
    const wrapped = measuring(async () => new Response('{}', { headers: { Date: DATE } }), clock, ticks(BASE, BASE));
    await wrapped();
    expect(clock.offsetMs()).toBe(500);
  });

  it.each<[string, unknown]>([
    ['no headers', {}],
    ['null headers', { headers: null }],
    ['headers with no get', { headers: {} }],
    ['a null answer', null],
    ['an undefined answer', undefined],
    ['a header that is absent', answer(null)],
  ])('gives no sample for an answer with %s, and still returns it', async (_name, res) => {
    const clock = new ClockOffset();
    const wrapped = measuring(async () => res, clock, ticks(BASE, BASE));
    expect(await wrapped()).toBe(res);
    expect(clock.offsetMs()).toBeUndefined();
  });

  it('gives no sample when reading the header throws, and still returns the answer', async () => {
    const res = {
      headers: {
        get: () => {
          throw new Error('no header');
        },
      },
    };
    const clock = new ClockOffset();
    const wrapped = measuring(async () => res, clock, ticks(BASE, BASE));
    expect(await wrapped()).toBe(res);
    expect(clock.offsetMs()).toBeUndefined();
  });

  it('still returns the answer when observe itself throws', async () => {
    const clock = new ClockOffset();
    vi.spyOn(clock, 'observe').mockImplementation(() => {
      throw new Error('observe');
    });
    const res = answer(DATE);
    const wrapped = measuring(async () => res, clock, ticks(BASE, BASE));
    expect(await wrapped()).toBe(res);
  });

  it('rejects with the same error when the fetch rejects, and observes nothing', async () => {
    const clock = new ClockOffset();
    const observe = vi.spyOn(clock, 'observe');
    const boom = new Error('network down');
    const wrapped = measuring(async () => {
      throw boom;
    }, clock, ticks(BASE, BASE));
    await expect(wrapped()).rejects.toBe(boom);
    expect(observe).not.toHaveBeenCalled();
    expect(clock.offsetMs()).toBeUndefined();
  });

  describe('a cached answer', () => {
    /** A real Response, whose header names are case-insensitive, with a `Date` and the given extra headers. */
    const cached = (extra: Record<string, string>): Response => new Response('{}', { headers: { Date: DATE, ...extra } });
    const offsetAfter = async (res: Response): Promise<number | undefined> => {
      const clock = new ClockOffset();
      const wrapped = measuring(async () => res, clock, ticks(BASE, BASE));
      expect(await wrapped()).toBe(res); // passed on unchanged either way
      return clock.offsetMs();
    };

    it.each<[string, Record<string, string>]>([
      ['no Age or X-Cache header', {}],
      ['Age: 0', { Age: '0' }],
      ['Age: 0 with spaces round it', { Age: ' 0 ' }],
      ['an empty Age', { Age: '' }],
      ['X-Cache: Miss from cloudfront', { 'X-Cache': 'Miss from cloudfront' }],
      ['X-Cache: Error from cloudfront', { 'X-Cache': 'Error from cloudfront' }],
      ['Age: 0 and X-Cache: Miss from cloudfront', { Age: '0', 'X-Cache': 'Miss from cloudfront' }],
    ])('is measured with %s', async (_name, extra) => {
      expect(await offsetAfter(cached(extra))).toBe(500);
    });

    it.each<[string, Record<string, string>]>([
      ['Age: 3', { Age: '3' }],
      ['Age: 1', { Age: '1' }],
      ['Age: 00003', { Age: '00003' }],
      ['Age: 3600', { Age: '3600' }],
      ['an Age that is not a number', { Age: 'abc' }],
      ['X-Cache: Hit from cloudfront', { 'X-Cache': 'Hit from cloudfront' }],
      ['X-Cache: RefreshHit from cloudfront', { 'X-Cache': 'RefreshHit from cloudfront' }],
      ['X-Cache: hit, lower case', { 'X-Cache': 'hit' }],
      ['X-Cache: HIT, upper case', { 'X-Cache': 'HIT' }],
      ['X-Cache: hit with a proxy listed first', { 'X-Cache': 'Miss from proxy, Hit from cloudfront' }],
      ['Age: 0 but X-Cache: Hit from cloudfront', { Age: '0', 'X-Cache': 'Hit from cloudfront' }],
      ['Age: 3 and X-Cache: Miss from cloudfront', { Age: '3', 'X-Cache': 'Miss from cloudfront' }],
    ])('gives no sample with %s', async (_name, extra) => {
      expect(await offsetAfter(cached(extra))).toBeUndefined();
    });

    it('asks for the headers by their lower case names', async () => {
      const names: string[] = [];
      const get = (name: string): string | null => (names.push(name), name === 'date' ? DATE : null);
      const wrapped = measuring(async () => ({ headers: { get } }), new ClockOffset(), ticks(BASE, BASE));
      await wrapped();
      expect(names).toEqual(expect.arrayContaining(['age', 'x-cache', 'date']));
    });

    it('does not let a cached answer move an offset already measured', async () => {
      const clock = new ClockOffset();
      const fresh = measuring(async () => cached({}), clock, ticks(BASE, BASE));
      await fresh();
      expect(clock.offsetMs()).toBe(500);
      const stale = measuring(async () => cached({ Age: '30' }), clock, ticks(BASE + 40_000, BASE + 40_000));
      await stale();
      expect(clock.offsetMs()).toBe(500); // a sample of -39500 would have made the median -19500
    });

    it('still measures a later fresh answer after a cached one', async () => {
      const clock = new ClockOffset();
      await measuring(async () => cached({ Age: '30' }), clock, ticks(BASE, BASE))();
      expect(clock.offsetMs()).toBeUndefined();
      await measuring(async () => cached({ Age: '0' }), clock, ticks(BASE, BASE))();
      expect(clock.offsetMs()).toBe(500);
    });
  });

  it('gives no sample for a slow answer, as observe would', async () => {
    const clock = new ClockOffset();
    const wrapped = measuring(async () => answer(DATE), clock, ticks(BASE - MAX_ROUND_TRIP_MS - 1, BASE));
    await wrapped();
    expect(clock.offsetMs()).toBeUndefined();
  });
});
