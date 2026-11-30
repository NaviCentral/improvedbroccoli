import { describe, expect, it } from 'vitest';
import { attestationLabel, CLOCK_ZONES, dateIn, dayStartIn, formatClock, formatInstant, formatTick, isTimeZoneSetting, TickMark, tradingDate, utcOffsetLabel, zoneOf } from './time-format';

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi) / 1000;

describe('zones', () => {
  it('maps the settings to zones, with local meaning the computer own', () => {
    expect(zoneOf('utc')).toBe('UTC');
    expect(zoneOf('eastern')).toBe('America/New_York');
    expect(zoneOf('local')).toBeUndefined();
    expect(isTimeZoneSetting('eastern')).toBe(true);
    expect(isTimeZoneSetting('pacific')).toBe(false);
  });
});

describe('formatInstant', () => {
  it('shows the same instant in each chosen zone', () => {
    const t = at(2026, 11, 6, 15, 5); // 15:05 UTC, 10:05 EST
    expect(formatInstant(t, 'utc')).toBe('Fri, Nov 6, 2026, 15:05 UTC');
    expect(formatInstant(t, 'eastern')).toBe('Fri, Nov 6, 2026, 10:05 EST');
  });

  it('knows about daylight time', () => {
    expect(formatInstant(at(2026, 7, 1, 16, 0), 'eastern')).toBe('Wed, Jul 1, 2026, 12:00 EDT');
  });

  it('uses a 24-hour clock, with midnight as 00', () => {
    expect(formatInstant(at(2026, 11, 6, 0, 0), 'utc')).toBe('Fri, Nov 6, 2026, 00:00 UTC');
  });
});

describe('formatTick', () => {
  it('shows the true date of the instant in the chosen zone, even where it differs from UTC', () => {
    const lateEvening = at(2026, 11, 7, 2, 0); // Nov 7 02:00 UTC is still Nov 6 in Eastern
    expect(formatTick(lateEvening, TickMark.DayOfMonth, 'utc', false)).toBe('Nov 7');
    expect(formatTick(lateEvening, TickMark.DayOfMonth, 'eastern', false)).toBe('Nov 6');
  });

  it('labels daily bars by their Eastern trading date whatever zone is chosen', () => {
    const open = at(2026, 11, 6, 5, 0); // Eastern midnight starting Nov 6
    for (const zone of ['local', 'utc', 'eastern'] as const) {
      expect(formatTick(open, TickMark.DayOfMonth, zone, true)).toBe('Nov 6');
    }
  });
});

describe('tradingDate', () => {
  it('names the Eastern day a daily bar covers, from its open', () => {
    expect(tradingDate(at(2026, 11, 6, 5, 0))).toMatchObject({ month: 'Nov', day: '6', year: '2026', weekday: 'Fri' });
  });

  it('is unmoved by the hour a clock change shifts the open', () => {
    // The bar for Sunday Mar 8 2026 (EST midnight, 05:00Z), and Monday Mar 9 (EDT midnight, 04:00Z). On the grid
    // the Monday bar's slot is an hour later (05:00Z): both still name their own day.
    expect(tradingDate(at(2026, 3, 8, 5, 0))).toMatchObject({ month: 'Mar', day: '8' });
    expect(tradingDate(at(2026, 3, 9, 4, 0))).toMatchObject({ month: 'Mar', day: '9' });
    expect(tradingDate(at(2026, 3, 9, 5, 0))).toMatchObject({ month: 'Mar', day: '9' });
    // What the panel really passes for a daily bar is Kalshi's end stamp minus 24 hours. For the bar covering Mar 8
    // (EST midnight to EDT midnight, ending 04:00Z on Mar 9) that is 04:00Z on Mar 8, which is 23:00 on Mar 7 in
    // Eastern time: only the noon safeguard keeps it on its own day.
    expect(tradingDate(at(2026, 3, 8, 4, 0))).toMatchObject({ month: 'Mar', day: '8' });
    expect(tradingDate(at(2026, 11, 1, 4, 0))).toMatchObject({ month: 'Nov', day: '1' }); // the fall change: EDT midnight
    expect(tradingDate(at(2026, 11, 2, 5, 0))).toMatchObject({ month: 'Nov', day: '2' }); // and EST midnight
  });
});

describe('attestationLabel', () => {
  const now = 1_000_000;
  it('leads with the state: OK, expires, expired, or unknown', () => {
    expect(attestationLabel('ok', now + 7 * 86_400 + 100, now)).toBe('Location OK · 7 d');
    expect(attestationLabel('warn', now + 2 * 86_400 + 100, now)).toBe('Location expires in 2 d');
    expect(attestationLabel('expired', now - 100, now)).toBe('Location expired');
    expect(attestationLabel('unknown', null, now)).toBe('Location: unknown');
    expect(attestationLabel('ok', null, now)).toBe('Location: unknown');
  });
  it('counts hours under a day, and never goes negative', () => {
    expect(attestationLabel('ok', now + 5 * 3600 + 60, now)).toBe('Location OK · 5 h');
    expect(attestationLabel('warn', now + 5 * 3600 + 60, now)).toBe('Location expires in 5 h');
    expect(attestationLabel('warn', now + 600, now)).toBe('Location expires in <1 h');
    // A warning level read before the expiry, shown after it: the expiry time decides.
    expect(attestationLabel('warn', now - 5, now)).toBe('Location expired');
    expect(attestationLabel('ok', now, now)).toBe('Location expired');
  });
});

describe('utcOffsetLabel', () => {
  it('writes the offset with the real minus sign, and the minutes only when they are not whole hours', () => {
    expect(utcOffsetLabel(0)).toBe('UTC');
    expect(utcOffsetLabel(-300)).toBe('UTC−5');
    expect(utcOffsetLabel(60)).toBe('UTC+1');
    expect(utcOffsetLabel(330)).toBe('UTC+5:30');
    expect(utcOffsetLabel(345)).toBe('UTC+5:45');
    expect(utcOffsetLabel(-570)).toBe('UTC−9:30');
    expect(utcOffsetLabel(840)).toBe('UTC+14');
  });
});

describe('formatClock', () => {
  it('shows a 24-hour time with seconds and the zone offset, in each zone', () => {
    const ms = at(2026, 11, 6, 15, 5) * 1000 + 23_000; // 15:05:23 UTC, 10:05:23 EST
    expect(formatClock(ms, 'utc')).toBe('15:05:23 UTC');
    expect(formatClock(ms, 'eastern')).toBe('10:05:23 UTC−5');
  });

  it('takes the offset of that moment, so daylight time reads one hour less behind', () => {
    expect(formatClock(at(2026, 7, 1, 16, 0) * 1000 + 7_000, 'eastern')).toBe('12:00:07 UTC−4');
  });

  it('writes midnight as 00 and drops the milliseconds', () => {
    expect(formatClock(at(2026, 11, 6, 0, 0) * 1000 + 999, 'utc')).toBe('00:00:00 UTC');
  });

  it('shows the computer own zone for local, with an offset that matches the Date it is given', () => {
    const ms = at(2026, 7, 1, 16, 0) * 1000;
    const text = formatClock(ms, 'local');
    expect(text).toMatch(/^\d{2}:\d{2}:\d{2} UTC([−+]\d{1,2}(:\d{2})?)?$/);
    const behind = -new Date(ms).getTimezoneOffset(); // minutes ahead of UTC
    expect(text.endsWith(utcOffsetLabel(behind))).toBe(true);
  });
});

describe('CLOCK_ZONES', () => {
  it('offers each setting once, the exchange named as the exchange', () => {
    expect(CLOCK_ZONES.map((z) => z.value)).toEqual(['local', 'utc', 'eastern']);
    expect(CLOCK_ZONES.find((z) => z.value === 'eastern')!.label).toBe('Exchange (US Eastern)');
  });
});

describe('dateIn', () => {
  it('gives the date as the zone has it', () => {
    const t = at(2026, 11, 7, 2, 0); // Nov 7 02:00 UTC, still Nov 6 in Eastern
    expect(dateIn(t, 'utc')).toBe('2026-11-07');
    expect(dateIn(t, 'eastern')).toBe('2026-11-06');
  });
});

describe('dayStartIn', () => {
  it('finds the start of a day in UTC and in Eastern', () => {
    expect(dayStartIn('2026-11-06', 'utc')).toBe(at(2026, 11, 6, 0, 0));
    expect(dayStartIn('2026-11-06', 'eastern')).toBe(at(2026, 11, 6, 5, 0)); // EST
    expect(dayStartIn('2026-07-01', 'eastern')).toBe(at(2026, 7, 1, 4, 0)); // EDT
  });

  it('gets a 23-hour day (spring) and a 25-hour day (autumn) right in Eastern', () => {
    const hours = (a: string, b: string) => (dayStartIn(b, 'eastern')! - dayStartIn(a, 'eastern')!) / 3600;
    expect(dayStartIn('2026-03-08', 'eastern')).toBe(at(2026, 3, 8, 5, 0));
    expect(dayStartIn('2026-03-09', 'eastern')).toBe(at(2026, 3, 9, 4, 0));
    expect(hours('2026-03-08', '2026-03-09')).toBe(23);
    expect(dayStartIn('2026-11-01', 'eastern')).toBe(at(2026, 11, 1, 4, 0));
    expect(dayStartIn('2026-11-02', 'eastern')).toBe(at(2026, 11, 2, 5, 0));
    expect(hours('2026-11-01', '2026-11-02')).toBe(25);
  });

  it('is the first instant of its day, whichever zone: one second earlier is the day before', () => {
    for (const zone of ['local', 'utc', 'eastern'] as const) {
      for (const day of ['2026-03-08', '2026-03-09', '2026-07-01', '2026-11-01', '2026-11-02', '2026-12-31', '2024-02-29']) {
        const start = dayStartIn(day, zone)!;
        expect(dateIn(start, zone)).toBe(day);
        expect(dateIn(start - 1, zone)).not.toBe(day);
      }
    }
  });

  it('says null for text that is not a real date', () => {
    for (const bad of ['', '2026-02-30', '2025-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '2026-1-1', '26-01-01', 'tomorrow', '2026-01-01 ', '2026/01/01']) {
      expect(dayStartIn(bad, 'eastern')).toBeNull();
    }
    expect(dayStartIn('2024-02-29', 'utc')).toBe(at(2024, 2, 29, 0, 0)); // a real leap day
  });
});
