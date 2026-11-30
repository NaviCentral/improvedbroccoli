import { describe, expect, it } from 'vitest';
import { marketLines } from './market-lines';

describe('the market a click is judged against, as two lines across the chart', () => {
  it('YES view: the best bid and ask at their YES prices, the ask above', () => {
    expect(marketLines(5000, 5100, 'yes')).toEqual([
      { key: 'market-ask', price: 51, tone: 'ask' },
      { key: 'market-bid', price: 50, tone: 'bid' },
    ]);
  });

  it('NO view: the YES ask mirrored is the NO bid, the YES bid mirrored the NO ask', () => {
    expect(marketLines(5000, 5100, 'no')).toEqual([
      { key: 'market-ask', price: 50, tone: 'ask' },
      { key: 'market-bid', price: 49, tone: 'bid' },
    ]);
  });

  it('draws nothing on a book a click is not judged against: a side missing or not a whole price, or the book locked or crossed', () => {
    expect(marketLines(null, 5100, 'yes')).toEqual([]);
    expect(marketLines(5000, null, 'no')).toEqual([]);
    for (const bad of [0, 10_000, 49.5, Number.NaN, undefined]) expect(marketLines(bad, 5100, 'yes')).toEqual([]);
    expect(marketLines(5000, 5000, 'yes')).toEqual([]);
    expect(marketLines(5100, 5000, 'no')).toEqual([]);
  });
});
