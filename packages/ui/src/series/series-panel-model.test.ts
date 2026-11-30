import { describe, expect, it } from 'vitest';
import { marketsWords, rowWhen } from './series-panel-model';

describe('a series panel row', () => {
  it('says when it closes or opens, and how many markets it has', () => {
    const now = Date.UTC(2026, 10, 25, 12, 0) / 1000;
    expect(rowWhen({ status: 'open', openTs: null, closeTs: Date.UTC(2026, 10, 25, 23, 0) / 1000 }, now, 'utc')).toBe('closes 23:00');
    expect(rowWhen({ status: 'upcoming', openTs: Date.UTC(2026, 10, 27, 10, 0) / 1000, closeTs: null }, now, 'utc')).toBe('opens Fri 27 Nov 10:00');
    expect(rowWhen({ status: 'open', openTs: null, closeTs: null }, now, 'utc')).toBe('');
    expect(marketsWords(6)).toBe('6 markets');
    expect(marketsWords(1)).toBe('1 market');
  });
});
