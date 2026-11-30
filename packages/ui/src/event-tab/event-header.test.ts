import { describe, expect, it } from 'vitest';
import { eventView, market } from '../test-support/event-view';
import { eventHeader } from './event-header';

const NOW = Date.UTC(2026, 10, 23, 12, 0, 0);
const at = (seconds: number) => NOW / 1000 + seconds;
const open = (...closeTs: number[]) => eventView({ title: 'NYC high temp', subTitle: 'Nov 23', markets: closeTs.map((c, i) => market(`M${i}`, { closeTs: c })) });

describe("the tab's event header", () => {
  it('shows the title, its sub-title, the time left to the earliest open close, and open', () => {
    expect(eventHeader(open(at(6 * 3600 + 12 * 60 + 5), at(86_400)), NOW, 'eastern')).toEqual({ title: 'NYC high temp', subtitle: 'Nov 23', closes: 'closes in 6h 12m', status: 'open' });
  });

  it('leaves out a sub-title that only repeats the title', () => {
    const view = eventView({ title: 'Highest temperature in New York City on Nov 25, 2026?', subTitle: 'On Nov 25, 2026', markets: [market('A', { closeTs: at(3600) })] });
    expect(eventHeader(view, NOW, 'local')).toMatchObject({ title: 'Highest temperature in New York City on Nov 25, 2026?', subtitle: null });
  });

  it('counts minutes under an hour, and days for a far close', () => {
    expect(eventHeader(open(at(35 * 60)), NOW, 'local').closes).toBe('closes in 35m');
    expect(eventHeader(open(at(3 * 86_400 + 4 * 3600)), NOW, 'local').closes).toBe('closes in 3d 4h');
    expect(eventHeader(open(at(120 * 86_400)), NOW, 'utc').closes).toBe('closes Mar 23, 2027');
  });

  it('writes a far close in every setting of the time zone, without throwing', () => {
    const far = open(Date.UTC(2027, 2, 1, 3, 0, 0) / 1000); // 22:00 on Feb 28 in New York
    expect(eventHeader(far, NOW, 'utc').closes).toBe('closes Mar 1, 2027');
    expect(eventHeader(far, NOW, 'eastern').closes).toBe('closes Feb 28, 2027');
    expect(eventHeader(far, NOW, 'local').closes).toMatch(/^closes [A-Z][a-z]{2} \d{1,2}, 2027$/);
  });

  it('ignores a market that is not open when it picks the close', () => {
    const view = eventView({ markets: [market('A', { status: 'finalized', closeTs: at(60) }), market('B', { closeTs: at(2 * 3600) })] });
    expect(eventHeader(view, NOW, 'local')).toMatchObject({ closes: 'closes in 2h', status: 'open' });
  });

  it('has no close for a closed or settled event, and says so', () => {
    const closed = eventView({ markets: [market('A', { status: 'closed' }), market('B', { status: 'finalized' })] });
    expect(eventHeader(closed, NOW, 'local')).toMatchObject({ closes: null, status: 'closed, awaiting settlement' });
    expect(eventHeader(eventView({ markets: [market('A', { status: 'finalized' })] }), NOW, 'local').status).toBe('settled');
  });

  it('says what is wrong with an event that is not ready, and is empty before any view', () => {
    expect(eventHeader(eventView({ state: 'reading' }), NOW, 'local')).toMatchObject({ closes: null, status: 'reading' });
    expect(eventHeader(eventView({ state: 'failed' }), NOW, 'local').status).toBe("couldn't be read");
    expect(eventHeader(eventView({ state: 'not-found' }), NOW, 'local').status).toBe('not found');
    expect(eventHeader(undefined, NOW, 'local')).toEqual({ title: '', subtitle: null, closes: null, status: '' });
  });
});
