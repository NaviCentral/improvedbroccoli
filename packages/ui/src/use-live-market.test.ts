import { describe, expect, it } from 'vitest';
import { tickerBoxSpec } from './use-live-market';

describe('the ticker box subscription', () => {
  it('asks for the quote and the book (no bars) and for the market to be recorded', () => {
    // strict: the exact message fields; the core's recording-path test sends the same message through the data channel
    expect(tickerBoxSpec('KXSYNBUSY-TODAY-T50')).toStrictEqual({ ticker: 'KXSYNBUSY-TODAY-T50', periodMinutes: 60, book: true, bars: false, record: true });
  });
});
