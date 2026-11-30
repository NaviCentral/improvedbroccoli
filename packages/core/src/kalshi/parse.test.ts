import { describe, expect, it } from 'vitest';
import { parseExactDecimal } from './decimal';
import {
  syntheticBalance,
  syntheticEvent,
  syntheticEventFeeChange,
  syntheticEventPosition,
  syntheticHistoricalCandle,
  syntheticIncentiveProgram,
  syntheticLiveCandle,
  syntheticMarket,
  syntheticMarketPosition,
  syntheticSeries,
  syntheticSeriesFeeChange,
} from './fixtures';
import {
  isoToMs,
  isoToSeconds,
  parseBalance,
  parseCandle,
  parseCutoff,
  parseEvent,
  parseEventFeeChange,
  parseEventWithMarkets,
  holdsAny,
  parseIncentiveProgram,
  parseItems,
  parseMarket,
  parsePage,
  parsePositionsPage,
  parseSeries,
  parseSeriesFeeChange,
} from './parse';

describe('parseMarket', () => {
  it('converts prices, quantities and times to integers', () => {
    const m = parseMarket(syntheticMarket());
    expect(m.ticker).toBe('KXTEST-26JAN01-T50');
    expect(m.yesBid).toBe(4200);
    expect(m.yesAsk).toBe(4500);
    expect(m.noBid).toBe(5500);
    expect(m.lastPrice).toBe(4400);
    expect(m.volume).toBe(123450);
    expect(m.openInterest).toBe(99999);
    expect(m.yesBidSize).toBe(1000);
    expect(m.openTs).toBe(Date.UTC(2026, 0, 1, 1) / 1000);
    expect(m.createdTs).toBe(Date.UTC(2026, 0, 1) / 1000); // sub-second part dropped
    expect(m.priceRanges).toEqual([{ start: 0, end: 10000, step: 100 }]);
    expect(m.floorStrike).toBe('50.5');
    expect(m.capStrike).toBeNull();
    expect(m.result).toBeNull(); // empty string means no result yet
    expect(m.isCombo).toBe(false);
  });

  it('ignores fields it does not map, so a new field from Kalshi cannot break it', () => {
    const m = parseMarket(syntheticMarket({ a_new_field_from_kalshi: { nested: true } }));
    expect(m.ticker).toBe('KXTEST-26JAN01-T50');
    expect(m).not.toHaveProperty('a_new_field_from_kalshi');
    expect(m).not.toHaveProperty('raw');
  });

  it('maps the rules text, expected expiry and notional value', () => {
    const m = parseMarket(
      syntheticMarket({
        rules_primary: 'Resolves Yes if the synthetic index closes above 50.',
        rules_secondary: 'Rounded to one decimal.',
        expected_expiration_time: '2026-01-02T06:00:00Z',
        notional_value_dollars: '1.0000',
      }),
    );
    expect(m.rulesPrimary).toBe('Resolves Yes if the synthetic index closes above 50.');
    expect(m.rulesSecondary).toBe('Rounded to one decimal.');
    expect(m.expectedExpirationTs).toBe(Date.UTC(2026, 0, 2, 6) / 1000);
    expect(m.notionalValue).toBe(10000);
    expect(parseMarket(syntheticMarket({ rules_primary: undefined })).rulesPrimary).toBe(''); // absent -> empty text
  });

  it('tolerates missing optional fields', () => {
    const m = parseMarket({ ticker: 'KXTEST-X', event_ticker: 'KXTEST' });
    expect(m.yesBid).toBeNull();
    expect(m.volume).toBeNull();
    expect(m.priceRanges).toEqual([]);
    expect(m.exchangeIndex).toBe(0);
    expect(m.title).toBe('');
  });

  describe('whether Kalshi gave the shard (`exchangeIndexGiven`)', () => {
    it.each([0, 1, 3, 12])('is true for a whole number in exchange_index: %s', (n) => {
      const m = parseMarket(syntheticMarket({ exchange_index: n }));
      expect(m.exchangeIndexGiven).toBe(true);
      expect(m.exchangeIndex).toBe(n);
    });

    it('is true for a shard of 0 that Kalshi gave, and false for one it left out, though both read as shard 0', () => {
      const given = parseMarket(syntheticMarket({ exchange_index: 0 }));
      const absent = parseMarket({ ticker: 'KXTEST-X', event_ticker: 'KXTEST' });
      expect(given.exchangeIndex).toBe(0);
      expect(absent.exchangeIndex).toBe(0);
      expect(given.exchangeIndexGiven).toBe(true);
      expect(absent.exchangeIndexGiven).toBe(false);
    });

    it.each<[string, unknown]>([
      ['absent', undefined],
      ['null', null],
      ['a string', '3'],
      ['a string of 0', '0'],
      ['a fraction', 1.5],
      ['2.5', 2.5],
      ['a fraction near 0', 0.5],
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['a boolean', true],
      ['an object', {}],
      ['a list', [1]],
    ])('is false, and the shard reads as 0, when exchange_index is %s', (_name, value) => {
      const m = parseMarket(syntheticMarket({ exchange_index: value }));
      expect(m.exchangeIndexGiven).toBe(false);
      expect(m.exchangeIndex).toBe(0);
    });

    it.each<[string, unknown, boolean]>([
      ['0', 0, true],
      ['3', 3, true],
      ['-1', -1, false],
      ['1e21, a whole number that is not a safe integer', 1e21, false],
      ['2.5', 2.5, false],
      ['a string', '3', false],
    ])('requires a non-negative safe integer: %s gives %s', (_name, value, given) => {
      const m = parseMarket(syntheticMarket({ exchange_index: value }));
      expect(m.exchangeIndexGiven).toBe(given);
      // A shard not given reads as 0, never as the value Kalshi sent.
      expect(m.exchangeIndex).toBe(given ? value : 0);
    });

    it('is false when the key is not there at all', () => {
      const raw: Record<string, unknown> = { ...syntheticMarket() };
      delete raw.exchange_index;
      expect('exchange_index' in raw).toBe(false);
      expect(parseMarket(raw).exchangeIndexGiven).toBe(false);
    });

    it('is always a boolean, never undefined', () => {
      expect(typeof parseMarket({ ticker: 'KXTEST-X', event_ticker: 'KXTEST' }).exchangeIndexGiven).toBe('boolean');
    });
  });

  it('requires a ticker and an event ticker', () => {
    expect(() => parseMarket({ event_ticker: 'E' })).toThrow(TypeError);
    expect(() => parseMarket({ ticker: 'T' })).toThrow(TypeError);
    expect(() => parseMarket(null)).toThrow(TypeError);
  });

  it('flags combos by collection ticker, shard 1 or ticker prefix', () => {
    expect(parseMarket(syntheticMarket({ mve_collection_ticker: 'KXMVE-COLL' })).isCombo).toBe(true);
    expect(parseMarket(syntheticMarket({ exchange_index: 1 })).isCombo).toBe(true);
    expect(parseMarket(syntheticMarket({ ticker: 'KXMVECROSS-1' })).isCombo).toBe(true);
    expect(parseMarket(syntheticMarket({ exchange_index: 3 })).isCombo).toBe(false);
  });

  it('drops a price with hidden precision to null, and says so, rather than rounding it', () => {
    const warnings: string[] = [];
    const m = parseMarket(syntheticMarket({ yes_bid_dollars: '0.42001' }), (w) => warnings.push(w));
    expect(m.yesBid).toBeNull();
    expect(m.yesAsk).toBe(4500); // the rest of the market is intact
    expect(warnings).toEqual(['market KXTEST-26JAN01-T50: "yes_bid_dollars" is not a usable number']);
    expect(warnings.join()).not.toContain('42001'); // warnings carry no data
  });

  it('reads a bare JSON number through its text, not through float arithmetic', () => {
    const m = parseMarket(syntheticMarket({ yes_bid_dollars: 0.63, volume_fp: 12.5 }));
    expect(m.yesBid).toBe(6300);
    expect(m.volume).toBe(1250);
  });

  it('warns about a field of the wrong type instead of silently nulling it', () => {
    const warnings: string[] = [];
    const m = parseMarket(syntheticMarket({ yes_ask_dollars: { x: 1 }, last_price_dollars: '1e-3' }), (w) => warnings.push(w));
    expect(m.yesAsk).toBeNull();
    expect(m.lastPrice).toBeNull();
    expect(warnings).toHaveLength(2);
  });

  it('makes the whole tick band list unknown ([]) when any one band cannot be read, with a warning', () => {
    const good = { start: '0', end: '1', step: '0.01' };
    const bad: unknown[] = [
      { start: '0', end: '1', step: '0' },
      { start: '0', end: '1', step: '-0.01' },
      { start: 'x', end: '1', step: '0.01' },
      { start: '0', end: null, step: '0.01' },
      { start: '0', end: '1' },
      'x',
      null,
    ];
    for (const b of bad) {
      const warnings: string[] = [];
      const m = parseMarket(syntheticMarket({ price_ranges: [good, b] }), (w) => warnings.push(w));
      expect(m.priceRanges).toEqual([]); // not [good]: that would judge a price by the bands that happened to read
      expect(warnings.length).toBeGreaterThan(0);
    }
    expect(parseMarket(syntheticMarket({ price_ranges: [good] })).priceRanges).toEqual([{ start: 0, end: 10000, step: 100 }]);
  });
});

describe('parseEvent and parseSeries', () => {
  it('parses an event', () => {
    const e = parseEvent(syntheticEvent());
    expect(e.seriesTicker).toBe('KXTEST');
    expect(e.mutuallyExclusive).toBe(true);
    expect(e.settlementSources).toBe('[{"name":"Synthetic Source","url":"https://source.test"}]');
    expect(parseEvent(syntheticEvent({ settlement_sources: undefined })).settlementSources).toBe('[]');
    expect(e.lastUpdatedTs).toBe(Date.UTC(2026, 0, 1) / 1000);
    expect(() => parseEvent({ event_ticker: 'E' })).toThrow(TypeError);
  });

  it('parses a series, keeping the fee fields as text', () => {
    const s = parseSeries(syntheticSeries());
    expect(s.feeType).toBe('quadratic');
    expect(s.feeMultiplier).toBe('1');
    expect(s.tags).toEqual(['Synthetic', 'Test']);
    expect(parseSeries(syntheticSeries({ fee_multiplier: '0.5' })).feeMultiplier).toBe('0.5');
    expect(parseSeries(syntheticSeries({ tags: null })).tags).toEqual([]);
  });

  it('reads the shard as a whole number and anything else as 0: a fraction, NaN or a string never reaches the number', () => {
    expect(parseEvent(syntheticEvent({ exchange_index: 3 })).exchangeIndex).toBe(3);
    expect(parseSeries(syntheticSeries({ exchange_index: 3 })).exchangeIndex).toBe(3);
    for (const value of [1.5, 2.5, 0.5, NaN, Infinity, '3', null, true]) {
      expect(parseEvent(syntheticEvent({ exchange_index: value })).exchangeIndex).toBe(0);
      expect(parseSeries(syntheticSeries({ exchange_index: value })).exchangeIndex).toBe(0);
    }
  });
});

describe('parseCandle', () => {
  const end = 1_800_000_000;

  it('parses a live-tier candle and shifts its stamp to the bar open', () => {
    const c = parseCandle(syntheticLiveCandle(end), 60);
    expect(c.endTs).toBe(end);
    expect(c.openTs).toBe(end - 3600);
    expect(c.periodMinutes).toBe(60);
    expect(c.price).toEqual({ open: 4000, high: 4500, low: 3900, close: 4400, mean: 4200, previous: null });
    expect(c.yesBid.close).toBe(4300);
    expect(c.yesAsk.high).toBe(4600);
    expect(c.volume).toBe(1250);
    expect(c.openInterest).toBe(50000);
  });

  it('parses a historical-tier candle to the same values', () => {
    const live = parseCandle(syntheticLiveCandle(end), 1);
    const hist = parseCandle(syntheticHistoricalCandle(end), 1);
    expect(hist).toEqual(live);
  });

  it('uses nulls for a bar with no trades', () => {
    const c = parseCandle(
      syntheticLiveCandle(end, { price: {}, volume_fp: '0.00' }),
      1440,
    );
    expect(c.price).toEqual({ open: null, high: null, low: null, close: null, mean: null, previous: null });
    expect(c.volume).toBe(0);
    expect(c.openTs).toBe(end - 86400);
  });

  it('reads the previous trade price of a bar with no trade', () => {
    // How Kalshi really sends a quiet bar: no trade prices, only the last trade before it.
    const live = parseCandle(syntheticLiveCandle(end, { price: { previous_dollars: '0.1100' }, volume_fp: '0.00' }), 1);
    expect(live.price).toEqual({ open: null, high: null, low: null, close: null, mean: null, previous: 1100 });
    expect(live.volume).toBe(0);
    expect(live.yesBid.close).toBe(4300); // the quotes are still there
    const hist = parseCandle(syntheticHistoricalCandle(end, { price: { previous: '0.1100' } }), 1);
    expect(hist.price.previous).toBe(1100);
  });

  it('reads numeric volume and open interest instead of zeroing them', () => {
    const c = parseCandle(syntheticLiveCandle(end, { volume_fp: 12.5, open_interest_fp: 7 }), 60);
    expect(c.volume).toBe(1250);
    expect(c.openInterest).toBe(700);
  });

  it('refuses a bar with an unusable value, instead of storing a made-up zero or null', () => {
    expect(() => parseCandle(syntheticLiveCandle(end, { volume_fp: 'lots' }), 60)).toThrow(/volume_fp: unusable number/);
    expect(() => parseCandle(syntheticLiveCandle(end, { open_interest_fp: '1.234' }), 60)).toThrow(/unusable number/); // hidden precision
    expect(() => parseCandle(syntheticLiveCandle(end, { price: { close_dollars: '0.44001' } }), 60)).toThrow(/price close: unusable number/);
    expect(() => parseCandle(syntheticLiveCandle(end, { price: { mean_dollars: 'x' } }), 60)).toThrow(/price mean: unusable number/);
    expect(() => parseCandle(syntheticLiveCandle(end, { price: { previous_dollars: {} } }), 60)).toThrow(/price previous: unexpected type/);
  });

  it('says which block of a candle a bad value was in, without quoting the value', () => {
    expect(() => parseCandle(syntheticLiveCandle(end, { yes_bid: { close_dollars: '0.12345' } }), 60)).toThrow(`candle ${end} yes_bid close: unusable number`);
    try {
      parseCandle(syntheticLiveCandle(end, { yes_ask: { open_dollars: 'SECRET-VALUE' } }), 60);
    } catch (err) {
      expect((err as Error).message).not.toContain('SECRET-VALUE');
    }
  });

  it('still accepts absent fields: a bar with no trade has only a previous price', () => {
    const c = parseCandle({ end_period_ts: end, price: { previous_dollars: '0.3000' }, volume_fp: '0.00' }, 60);
    expect(c.price).toEqual({ open: null, high: null, low: null, close: null, mean: null, previous: 3000 });
    expect(c.volume).toBe(0);
  });

  it('requires an integer end_period_ts', () => {
    expect(() => parseCandle({}, 1)).toThrow(TypeError);
    expect(() => parseCandle({ end_period_ts: 1.5 }, 1)).toThrow(TypeError);
  });
});

describe('parseCutoff, parsePage, isoToSeconds', () => {
  it('parses the archive cutoffs to seconds', () => {
    const c = parseCutoff({
      market_settled_ts: '2026-01-01T00:00:00Z',
      trades_created_ts: '2026-01-02T00:00:00Z',
      orders_updated_ts: '2026-01-03T00:00:00Z',
    });
    expect(c.marketSettledTs).toBe(Date.UTC(2026, 0, 1) / 1000);
    expect(c.ordersUpdatedTs).toBe(Date.UTC(2026, 0, 3) / 1000);
    expect(() => parseCutoff({ market_settled_ts: 'nope' })).toThrow(TypeError);
  });

  it('reads a page and treats an empty cursor as the last page', () => {
    const next = parsePage({ markets: [syntheticMarket()], cursor: 'abc' }, 'markets', parseMarket);
    expect(next.items).toHaveLength(1);
    expect(next.cursor).toBe('abc');
    expect(parsePage({ markets: [], cursor: '' }, 'markets', parseMarket).cursor).toBeNull();
    expect(parsePage({ markets: [] }, 'markets', parseMarket).cursor).toBeNull();
    expect(() => parsePage({}, 'markets', parseMarket)).toThrow(TypeError);
  });

  it('fails the read when the cursor is present but not text, instead of ending the paging', () => {
    expect(() => parsePage({ markets: [], cursor: 7 }, 'markets', parseMarket)).toThrow(TypeError);
    expect(() => parsePage({ markets: [], cursor: ['a'] }, 'markets', parseMarket)).toThrow(TypeError);
    expect(parsePage({ markets: [], cursor: null }, 'markets', parseMarket).cursor).toBeNull();
  });

  it('skips an item that fails and keeps the rest of the page, reporting the skip', () => {
    const warnings: string[] = [];
    const page = parsePage(
      {
        markets: [
          syntheticMarket({ ticker: 'KXTEST-A' }),
          { ticker: 'KXTEST-B' }, // no event ticker: unusable
          syntheticMarket({ ticker: 'KXTEST-C' }),
        ],
        cursor: 'next',
      },
      'markets',
      parseMarket,
      (w) => warnings.push(w),
    );
    expect(page.items.map((m) => m.ticker)).toEqual(['KXTEST-A', 'KXTEST-C']);
    expect(page.cursor).toBe('next'); // paging continues past the bad record
    expect(page.skipped).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^markets\[1\] skipped/);
    expect(parsePage({ markets: [syntheticMarket()] }, 'markets', parseMarket).skipped).toBe(0);
  });

  it('never quotes a value from a non-parser error in a warning', () => {
    const warnings: string[] = [];
    parsePage(
      { things: [{}] },
      'things',
      () => {
        throw new RangeError('not a plain decimal: "0.4200123"'); // the kind money.ts throws
      },
      (w) => warnings.push(w),
    );
    expect(warnings).toEqual(['things[0] skipped: invalid record']);
    expect(warnings.join()).not.toContain('0.4200123');
  });

  it('turns bad timestamps into null', () => {
    expect(isoToSeconds('not a date')).toBeNull();
    expect(isoToSeconds(undefined)).toBeNull();
    expect(isoToSeconds('')).toBeNull();
  });
});

describe('isoToSeconds is strict about the zone and the shape', () => {
  it('accepts a zone letter or an offset, with or without fractions', () => {
    expect(isoToSeconds('2026-01-02T00:00:00Z')).toBe(1767312000);
    expect(isoToSeconds('2026-01-02T00:00:00.123456Z')).toBe(1767312000);
    expect(isoToSeconds('2026-01-02T02:00:00+02:00')).toBe(1767312000);
    expect(isoToSeconds('2026-01-01T19:00:00-0500')).toBe(1767312000);
    expect(isoToSeconds('2026-01-02T00:00Z')).toBe(1767312000);
  });

  it('refuses a stamp with no zone (it would be read as local time), a bare number, or other shapes', () => {
    for (const v of ['2026-01-02T00:00:00', '1', '2026', '2026-01-02', 'Jan 2 2026', '0', ' 2026-01-02T00:00:00Z', 20260102, null, undefined, '']) {
      expect(isoToSeconds(v)).toBeNull();
    }
  });

  it('refuses an impossible date', () => {
    expect(isoToSeconds('2026-13-45T25:61:00Z')).toBeNull();
  });
});

describe('isoToMs is the same strict form in milliseconds', () => {
  const T0 = 1767312000000; // 2026-01-02T00:00:00Z

  it('accepts a zone letter or an offset, with or without seconds and fractions', () => {
    expect(isoToMs('2026-01-02T00:00:00Z')).toBe(T0);
    expect(isoToMs('2026-01-02T00:00Z')).toBe(T0);
    expect(isoToMs('2026-01-02T02:00:00+02:00')).toBe(T0);
    expect(isoToMs('2026-01-02T02:00+02:00')).toBe(T0);
    expect(isoToMs('2026-01-01T19:00:00-0500')).toBe(T0);
    expect(isoToMs('2026-01-01T19:00-05:00')).toBe(T0);
    expect(isoToMs('2026-01-02T05:30:00+0530')).toBe(T0);
  });

  it('keeps the fractional seconds, to the millisecond', () => {
    expect(isoToMs('2026-01-02T00:00:00.5Z')).toBe(T0 + 500);
    expect(isoToMs('2026-01-02T00:00:00.123Z')).toBe(T0 + 123);
    expect(isoToMs('2026-01-02T00:00:00.001Z')).toBe(T0 + 1);
    expect(isoToMs('2026-01-02T02:00:00.123+02:00')).toBe(T0 + 123);
    expect(isoToMs('2026-01-01T19:00:00.999-0500')).toBe(T0 + 999);
  });

  it('truncates finer fractions to the millisecond, and agrees with isoToSeconds', () => {
    expect(isoToMs('2026-01-02T00:00:00.123456Z')).toBe(T0 + 123);
    expect(isoToMs('2026-01-02T00:00:00.9999999Z')).toBe(T0 + 999);
    for (const v of ['2026-01-02T00:00:00.999Z', '2026-01-02T00:00:01Z', '2025-06-30T23:59:59.5+01:00']) {
      expect(Math.floor((isoToMs(v) as number) / 1000)).toBe(isoToSeconds(v));
    }
  });

  it('gives the epoch as 0 and a time before it as a negative number', () => {
    expect(isoToMs('1970-01-01T00:00:00Z')).toBe(0);
    expect(isoToMs('1969-12-31T23:59:59.500Z')).toBe(-500);
  });

  it('refuses a stamp with no zone, a date only, a bare number, or other shapes', () => {
    for (const v of ['2026-01-02T00:00:00', '2026-01-02T00:00:00.123', '2026-01-02T00:00', '2026-01-02', '12', '1', '0', '2026', '1767312000000', 'Jan 2 2026', '']) {
      expect(isoToMs(v)).toBeNull();
    }
  });

  it('refuses what is not a string', () => {
    for (const v of [12, 1767312000000, 0, null, undefined, {}, { toString: () => '2026-01-02T00:00:00Z' }, ['2026-01-02T00:00:00Z'], true, new Date(T0)]) {
      expect(isoToMs(v)).toBeNull();
    }
  });

  it('refuses a string with spaces, or a space for the T', () => {
    for (const v of [' 2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z ', '2026-01-02 00:00:00Z', '2026-01-02T00:00:00 Z', '2026-01-02T00:00:00 +02:00', '2026-01-02T00:00:00Z\n']) {
      expect(isoToMs(v)).toBeNull();
    }
  });

  it('refuses a time out of range, which Date.parse rejects', () => {
    for (const v of ['2026-13-45T25:61:00Z', '2026-01-02T25:00:00Z', '2026-01-02T00:61:00Z', '2026-13-02T00:00:00Z']) {
      expect(isoToMs(v)).toBeNull();
    }
  });
});

describe('what a market warns about', () => {
  it('warns about a time that is present but unusable, naming the field and not the value', () => {
    const warnings: string[] = [];
    const m = parseMarket(syntheticMarket({ open_time: '2026-01-01 01:00', close_time: 'SECRET' }), (w) => warnings.push(w));
    expect(m.openTs).toBeNull();
    expect(m.closeTs).toBeNull();
    expect(warnings).toEqual([
      'market KXTEST-26JAN01-T50: "open_time" is not a usable timestamp',
      'market KXTEST-26JAN01-T50: "close_time" is not a usable timestamp',
    ]);
  });

  it('says nothing about a time that is simply absent', () => {
    const warnings: string[] = [];
    parseMarket(syntheticMarket({ settlement_ts: undefined, expiration_time: '' }), (w) => warnings.push(w));
    expect(warnings).toEqual([]);
  });

  it('warns when a market is treated as a combo only by its shard or ticker prefix', () => {
    const warnings: string[] = [];
    expect(parseMarket(syntheticMarket({ exchange_index: 1 }), (w) => warnings.push(w)).isCombo).toBe(true);
    expect(parseMarket(syntheticMarket({ ticker: 'KXMVE-1' }), (w) => warnings.push(w)).isCombo).toBe(true);
    expect(warnings).toEqual([
      'market KXTEST-26JAN01-T50: treated as a combo by its shard or ticker prefix alone',
      'market KXMVE-1: treated as a combo by its shard or ticker prefix alone',
    ]);
  });

  it('does not warn for a market that names its combo collection', () => {
    const warnings: string[] = [];
    expect(parseMarket(syntheticMarket({ mve_collection_ticker: 'KXMVE-C' }), (w) => warnings.push(w)).isCombo).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('keeps a ticker with control characters on one short line in its warnings', () => {
    const warnings: string[] = [];
    const nl = String.fromCharCode(10);
    parseMarket(syntheticMarket({ ticker: 'A' + nl + 'FORGED' + 'x'.repeat(200), open_time: 'bad' }), (w) => warnings.push(w));
    expect(warnings[0]).not.toContain(nl);
    expect(warnings[0]!.length).toBeLessThan(140);
  });
});

describe('a market\'s strikes, payout fields and fee waiver', () => {
  it('maps the new fields', () => {
    const m = parseMarket(
      syntheticMarket({
        custom_strike: { round_digits: '2' },
        functional_strike: '{"0":0,"100":1}',
        settlement_bounds_type: 'default',
        expiration_value: '50.73',
        fee_waiver_expiration_time: '2026-01-03T00:00:00Z',
      }),
    );
    expect(m.customStrike).toBe('{"round_digits":"2"}');
    expect(m.functionalStrike).toBe('{"0":0,"100":1}');
    expect(m.settlementBoundsType).toBe('default');
    expect(m.expirationValue).toBe('50.73');
    expect(m.feeWaiverExpirationTs).toBe(Date.UTC(2026, 0, 3) / 1000);
  });

  it('reads them as null when absent, null or empty, without warning', () => {
    const warnings: string[] = [];
    const m = parseMarket(
      syntheticMarket({ custom_strike: null, functional_strike: null, expiration_value: '', fee_waiver_expiration_time: null }),
      (w) => warnings.push(w),
    );
    expect(m.customStrike).toBeNull();
    expect(m.functionalStrike).toBeNull();
    expect(m.settlementBoundsType).toBeNull();
    expect(m.expirationValue).toBeNull(); // an open market's value is empty
    expect(m.feeWaiverExpirationTs).toBeNull();
    expect(warnings).toEqual([]);
  });

  it('keeps a functional strike sent as an object as its JSON text', () => {
    expect(parseMarket(syntheticMarket({ functional_strike: { a: 1 } })).functionalStrike).toBe('{"a":1}');
  });

  it('stores strikes sent in exponent form as plain decimals', () => {
    const m = parseMarket(syntheticMarket({ floor_strike: 1e-7, cap_strike: 1.5e21 }));
    expect(m.floorStrike).toBe('0.0000001');
    expect(m.capStrike).toBe('1500000000000000000000');
    expect(parseExactDecimal(m.floorStrike!)).not.toBeNull(); // readable by the strict parser
    expect(parseExactDecimal(m.capStrike!)).not.toBeNull();
    expect(parseMarket(syntheticMarket({ floor_strike: '50.50' })).floorStrike).toBe('50.5');
  });

  it('reports a bad field, keeps a payout field as text and drops the rest, leaving the rest of the market intact', () => {
    const warnings: string[] = [];
    const m = parseMarket(
      syntheticMarket({
        floor_strike: 'SECRET-STRIKE',
        cap_strike: Number.NaN,
        custom_strike: [1, 2],
        functional_strike: 7,
        expiration_value: 51,
        settlement_bounds_type: true,
        strike_type: 5,
        fee_waiver_expiration_time: 'SECRET-TIME',
      }),
      (w) => warnings.push(w),
    );
    // Not a payout field: reported and not stored.
    expect(m.feeWaiverExpirationTs).toBeNull();
    // Payout fields, strikes and the settled value: present but unreadable is never absent, so each is kept as text.
    expect(m.expirationValue).toBe('"51"'); // a number's text would read as a decimal, so it is quoted
    expect(m.floorStrike).toBe('"SECRET-STRIKE"');
    expect(m.capStrike).toBe('null'); // NaN's JSON text: text, not a missing bound
    expect(m.customStrike).toBe('[1,2]');
    expect(m.functionalStrike).toBe('7');
    expect(m.settlementBoundsType).toBe('true');
    expect(m.strikeType).toBe('5');
    expect(m.yesBid).toBe(4200);
    expect(warnings).toHaveLength(8);
    for (const key of ['floor_strike', 'cap_strike', 'custom_strike', 'functional_strike', 'expiration_value', 'settlement_bounds_type', 'strike_type', 'fee_waiver_expiration_time']) {
      expect(warnings.some((w) => w.includes(key))).toBe(true);
    }
    expect(warnings.join()).not.toContain('SECRET');
  });

  it('reads an empty string as absent, and so is a custom strike of {}', () => {
    const warnings: string[] = [];
    const m = parseMarket(
      syntheticMarket({ custom_strike: {}, functional_strike: '', settlement_bounds_type: '', strike_type: '' }),
      (w) => warnings.push(w),
    );
    expect(m.customStrike).toBeNull();
    expect(m.functionalStrike).toBeNull();
    expect(m.settlementBoundsType).toBeNull();
    expect(m.strikeType).toBeNull();
    expect(parseMarket(syntheticMarket({ custom_strike: '' })).customStrike).toBeNull();
    expect(warnings).toEqual([]);
  });

  it('keeps a custom strike that is not an object as JSON text, whatever its type', () => {
    expect(parseMarket(syntheticMarket({ custom_strike: 'round_digits' })).customStrike).toBe('"round_digits"');
    expect(parseMarket(syntheticMarket({ custom_strike: false })).customStrike).toBe('false');
    expect(parseMarket(syntheticMarket({ custom_strike: { a: { b: 1 } } })).customStrike).toBe('{"a":{"b":1}}');
  });

  it('caps a payout field kept as text at 2,000 characters', () => {
    const m = parseMarket(syntheticMarket({ custom_strike: ['x'.repeat(5000)], strike_type: { k: 'y'.repeat(5000) } }));
    expect(m.customStrike).toHaveLength(2000);
    expect(m.strikeType).toHaveLength(2000);
    expect(m.customStrike!.startsWith('["xxx')).toBe(true);
  });

  it('keeps a settled value that is not text as text that never parses as a number, so the past-results check counts it off the grid', () => {
    const warnings: string[] = [];
    const kept = (over: Record<string, unknown>) => parseMarket(syntheticMarket(over), (w) => warnings.push(w));
    expect(kept({ expiration_value: 71.5 }).expirationValue).toBe('"71.5"');
    expect(kept({ expiration_value: true }).expirationValue).toBe('true');
    expect(kept({ expiration_value: { v: 1 } }).expirationValue).toBe('{"v":1}');
    expect(kept({ result: 1 }).result).toBe('"1"');
    expect(kept({ result: ['yes'] }).result).toBe('["yes"]');
    for (const text of [kept({ expiration_value: 71.5 }).expirationValue, kept({ expiration_value: true }).expirationValue, kept({ result: 1 }).result]) {
      expect(parseExactDecimal(text!)).toBeNull();
    }
    expect(warnings.some((w) => w.includes('expiration_value'))).toBe(true);
    expect(warnings.some((w) => w.includes('"result"'))).toBe(true);
    // Text, and nothing at all, are as before.
    expect(kept({ expiration_value: '71.5', result: 'yes' })).toMatchObject({ expirationValue: '71.5', result: 'yes' });
    expect(kept({ expiration_value: '', result: null })).toMatchObject({ expirationValue: null, result: null });
  });

  it('caps a settled value kept as text: an expiration value at 2,000 characters, a result at 200', () => {
    const m = parseMarket(syntheticMarket({ expiration_value: ['x'.repeat(5000)], result: { k: 'y'.repeat(5000) } }));
    expect(m.expirationValue).toHaveLength(2000);
    expect(m.result).toHaveLength(200); // a result can reach the chart's status line
  });

  it('reads a functional strike of {} as absent, like a custom strike of {}', () => {
    const warnings: string[] = [];
    expect(parseMarket(syntheticMarket({ functional_strike: {} }), (w) => warnings.push(w)).functionalStrike).toBeNull();
    expect(warnings).toEqual([]);
    // Anything else that isn't text is still kept, so it fails the $1 test rather than passing as none.
    expect(parseMarket(syntheticMarket({ functional_strike: [] })).functionalStrike).toBe('[]');
    expect(parseMarket(syntheticMarket({ functional_strike: { '': 0 } })).functionalStrike).toBe('{"":0}');
  });

  it('keeps a functional strike of the text "{}" as it is (a functional strike, which fails the $1 test), not as none', () => {
    expect(parseMarket(syntheticMarket({ functional_strike: '{}' })).functionalStrike).toBe('{}');
  });
});

describe('a strike that is present but unusable', () => {
  const unusable: unknown[] = ['SECRET', ' 50', '50 ', '+50', '5,0', '1e999', '.5', Number.NaN, Number.POSITIVE_INFINITY, true, [5], { v: 5 }, '"7"'];

  it('is kept as text that never reads as a number, so its market has no numeric bounds instead of a missing bound', () => {
    for (const v of unusable) {
      const m = parseMarket(syntheticMarket({ strike_type: 'between', floor_strike: v, cap_strike: v }));
      expect(m.floorStrike).not.toBeNull();
      expect(m.capStrike).not.toBeNull();
      expect(parseExactDecimal(m.floorStrike!)).toBeNull();
      expect(parseExactDecimal(m.capStrike!)).toBeNull();
      expect(Number.isNaN(Number(m.floorStrike))).toBe(true); // nor as a JavaScript number
    }
  });

  it('is reported by its field, not its value', () => {
    const warnings: string[] = [];
    parseMarket(syntheticMarket({ floor_strike: 'SECRET-FLOOR', cap_strike: { x: 'SECRET-CAP' } }), (w) => warnings.push(w));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('"floor_strike"');
    expect(warnings[1]).toContain('"cap_strike"');
    for (const w of warnings) expect(w).not.toMatch(/SECRET/);
  });

  it('is capped at 2,000 characters, like the payout fields', () => {
    const m = parseMarket(syntheticMarket({ floor_strike: 'x'.repeat(5000), cap_strike: ['y'.repeat(5000)] }));
    expect(m.floorStrike).toHaveLength(2000);
    expect(m.capStrike).toHaveLength(2000);
    expect(parseExactDecimal(m.floorStrike!)).toBeNull();
  });

  it('still reads absent, null and empty as no strike, without a warning', () => {
    const warnings: string[] = [];
    for (const v of [undefined, null, '']) {
      const m = parseMarket(syntheticMarket({ floor_strike: v, cap_strike: v }), (w) => warnings.push(w));
      expect([m.floorStrike, m.capStrike]).toEqual([null, null]);
    }
    expect(warnings).toEqual([]);
  });
});

describe('fee overrides and multipliers', () => {
  it('maps an event\'s fee overrides, the multiplier as a plain decimal', () => {
    const e = parseEvent(syntheticEvent({ fee_type_override: 'quadratic', fee_multiplier_override: 5e-7 }));
    expect(e.feeTypeOverride).toBe('quadratic');
    expect(e.feeMultiplierOverride).toBe('0.0000005');
  });

  it('reads absent or null overrides as none', () => {
    const e = parseEvent(syntheticEvent());
    expect(e.feeTypeOverride).toBeNull();
    expect(e.feeMultiplierOverride).toBeNull();
    const n = parseEvent(syntheticEvent({ fee_type_override: null, fee_multiplier_override: null }));
    expect(n.feeTypeOverride).toBeNull();
    expect(n.feeMultiplierOverride).toBeNull();
  });

  it('keeps an override that is present but unreadable as text, and reports it, so it is never read as none', () => {
    const warnings: string[] = [];
    const e = parseEvent(syntheticEvent({ fee_type_override: 3, fee_multiplier_override: 'half' }), (w) => warnings.push(w));
    expect(e.feeTypeOverride).toBe('3');
    expect(e.feeMultiplierOverride).toBe('"half"');
    expect(parseExactDecimal(e.feeMultiplierOverride!)).toBeNull(); // the strict reader refuses it
    expect(e.seriesTicker).toBe('KXTEST');
    expect(warnings).toHaveLength(2);
    expect(warnings.join()).not.toContain('half');
    const odd = parseEvent(syntheticEvent({ fee_type_override: { a: 1 }, fee_multiplier_override: [1] }));
    expect(odd.feeTypeOverride).toBe('{"a":1}');
    expect(odd.feeMultiplierOverride).toBe('[1]');
  });

  it('reads an empty override as none, and a decimal one as plain text', () => {
    const e = parseEvent(syntheticEvent({ fee_type_override: '', fee_multiplier_override: '' }));
    expect(e.feeTypeOverride).toBeNull();
    expect(e.feeMultiplierOverride).toBeNull();
    expect(parseEvent(syntheticEvent({ fee_multiplier_override: '5E-7' })).feeMultiplierOverride).toBe('0.0000005');
  });

  it('caps an override kept as text at 200 characters', () => {
    const e = parseEvent(syntheticEvent({ fee_type_override: ['x'.repeat(500)], fee_multiplier_override: 'z'.repeat(500) }));
    expect(e.feeTypeOverride).toHaveLength(200);
    expect(e.feeMultiplierOverride).toHaveLength(200);
  });

  it('stores a series\' fee multiplier as a plain decimal, keeps \'\' when it is absent, and keeps an unreadable one as text', () => {
    expect(parseSeries(syntheticSeries({ fee_multiplier: 1e-7 })).feeMultiplier).toBe('0.0000001');
    expect(parseSeries(syntheticSeries({ fee_multiplier: undefined })).feeMultiplier).toBe('');
    expect(parseSeries(syntheticSeries({ fee_multiplier: null })).feeMultiplier).toBe('');
    expect(parseSeries(syntheticSeries({ fee_multiplier: '' })).feeMultiplier).toBe('');
    const warnings: string[] = [];
    expect(parseSeries(syntheticSeries({ fee_multiplier: 'x' }), (w) => warnings.push(w)).feeMultiplier).toBe('"x"');
    expect(parseSeries(syntheticSeries({ fee_multiplier: true })).feeMultiplier).toBe('true');
    expect(warnings).toHaveLength(1);
  });
});

describe('an event with its markets', () => {
  const nested = (markets: unknown[]) => ({ event: { ...syntheticEvent(), markets }, markets: [] });

  it('takes the markets nested in the event', () => {
    const r = parseEventWithMarkets(nested([syntheticMarket({ ticker: 'KXTEST-A' }), syntheticMarket({ ticker: 'KXTEST-B' })]));
    expect(r.event.eventTicker).toBe('KXTEST-26JAN01');
    expect(r.markets.map((m) => m.ticker)).toEqual(['KXTEST-A', 'KXTEST-B']);
  });

  it('falls back to the deprecated top-level list', () => {
    const r = parseEventWithMarkets({ event: syntheticEvent(), markets: [syntheticMarket({ ticker: 'KXTEST-T' })] });
    expect(r.markets.map((m) => m.ticker)).toEqual(['KXTEST-T']);
  });

  it('reads an empty list as an event with no markets, but fails when no list is there at all', () => {
    expect(parseEventWithMarkets(nested([]))).toMatchObject({ markets: [], skipped: 0 });
    expect(parseEventWithMarkets({ event: syntheticEvent(), markets: [] }).markets).toEqual([]);
    expect(() => parseEventWithMarkets({ event: syntheticEvent() })).toThrow(TypeError);
    expect(() => parseEventWithMarkets({ event: { ...syntheticEvent(), markets: null }, markets: null })).toThrow(TypeError);
    expect(() => parseEventWithMarkets({ event: { ...syntheticEvent(), markets: 'x' } })).toThrow(TypeError);
  });

  it('skips a market it can\'t read, reports it and counts it', () => {
    const warnings: string[] = [];
    const r = parseEventWithMarkets(
      nested([syntheticMarket({ ticker: 'KXTEST-A' }), { ticker: 'KXTEST-B' }, 7, syntheticMarket({ ticker: 'KXTEST-C' })]),
      (w) => warnings.push(w),
    );
    expect(r.markets.map((m) => m.ticker)).toEqual(['KXTEST-A', 'KXTEST-C']);
    expect(r.skipped).toBe(2);
    expect(warnings).toHaveLength(2);
    expect(parseEventWithMarkets(nested([syntheticMarket()])).skipped).toBe(0);
  });

  it('requires the event', () => {
    expect(() => parseEventWithMarkets({ markets: [] })).toThrow(TypeError);
  });

  it('reads each market\'s is_provisional: absent or null is false, a boolean is itself', () => {
    const r = parseEventWithMarkets(
      nested([
        syntheticMarket({ ticker: 'KXTEST-ABSENT' }),
        syntheticMarket({ ticker: 'KXTEST-NULL', is_provisional: null }),
        syntheticMarket({ ticker: 'KXTEST-FALSE', is_provisional: false }),
        syntheticMarket({ ticker: 'KXTEST-TRUE', is_provisional: true }),
      ]),
    );
    expect(r.markets.map((m) => [m.ticker, m.isProvisional])).toEqual([
      ['KXTEST-ABSENT', false],
      ['KXTEST-NULL', false],
      ['KXTEST-FALSE', false],
      ['KXTEST-TRUE', true],
    ]);
  });

  it('reads an is_provisional that isn\'t a boolean as unreadable, never as absent, and reports the field only', () => {
    for (const v of ['yes', 'true', 'false', 1, 0, {}, [], 'SECRET-VALUE']) {
      const warnings: string[] = [];
      const r = parseEventWithMarkets(nested([syntheticMarket({ is_provisional: v })]), (w) => warnings.push(w));
      expect(r.markets[0]!.isProvisional).toBe('unreadable');
      expect(r.skipped).toBe(0); // the market itself is kept
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('"is_provisional"');
      expect(warnings[0]).not.toContain('SECRET-VALUE');
    }
  });

  it('keeps is_provisional to the event read: a market read any other way (the catalog\'s) has none', () => {
    expect(parseMarket(syntheticMarket({ is_provisional: true }))).not.toHaveProperty('isProvisional');
  });
});

describe('the balance', () => {
  it('reads cash and portfolio value in $0.000001 units, like all money', () => {
    expect(parseBalance(syntheticBalance())).toEqual({ balance: 123_450_000, portfolioValue: 200_000_000, updatedTs: 1_767_225_600, breakdown: [{ exchangeIndex: 0, balance: 123_450_000 }] });
    expect(parseBalance(syntheticBalance({ balance_dollars: '0.0001' })).balance).toBe(100); // a direct member's grid
    expect(parseBalance(syntheticBalance({ balance_dollars: '1.234567' })).balance).toBe(1_234_567); // the 6 decimals Kalshi's strings can carry
  });

  it('fails the read when the balance or the portfolio value is missing or unusable, rather than guess', () => {
    expect(() => parseBalance(syntheticBalance({ balance_dollars: undefined }))).toThrow(TypeError);
    expect(() => parseBalance(syntheticBalance({ balance_dollars: '1.2345678' }))).toThrow(TypeError); // finer than improvedbroccoli's unit
    expect(() => parseBalance(syntheticBalance({ portfolio_value: undefined }))).toThrow(TypeError);
    expect(() => parseBalance(syntheticBalance({ portfolio_value: 12.5 }))).toThrow(TypeError);
    expect(() => parseBalance(null)).toThrow(TypeError);
  });

  it('reads the per-shard breakdown from the balance field of each item, all or nothing', () => {
    const rows = [{ exchange_index: 0, balance: '1.5000' }, { exchange_index: 2, balance: '10.000001' }, { exchange_index: 3, balance: '0.0000' }];
    expect(parseBalance(syntheticBalance({ balance_breakdown: rows })).breakdown).toEqual([
      { exchangeIndex: 0, balance: 1_500_000 },
      { exchangeIndex: 2, balance: 10_000_001 },
      { exchangeIndex: 3, balance: 0 },
    ]);
    const warnings: string[] = [];
    const bad: unknown[] = [
      undefined, // omitted (a subaccount-restricted key)
      'x',
      [{ exchange_index: 0, balance_dollars: '1.0000' }], // the wrong field name: unreadable, never zero
      [{ exchange_index: 0, balance: '1.0000' }, { exchange_index: 0, balance: '2.0000' }], // a repeated index
      [{ exchange_index: 0, balance: '1.0000' }, { exchange_index: 2, balance: '-1.0000' }],
      [{ exchange_index: 1.5, balance: '1.0000' }],
      [{ exchange_index: 0, balance: '1.0000001' }], // finer than a micro-dollar
    ];
    for (const b of bad) expect(parseBalance(syntheticBalance({ balance_breakdown: b }), (w) => warnings.push(w))).not.toHaveProperty('breakdown');
    expect(warnings).toHaveLength(bad.length - 1);
  });

  it('reports an unusable update time and reads it as null', () => {
    const warnings: string[] = [];
    expect(parseBalance(syntheticBalance({ updated_ts: 'soon' }), (w) => warnings.push(w)).updatedTs).toBeNull();
    expect(warnings).toHaveLength(1);
  });
});

describe('positions', () => {
  const page = (overrides: Record<string, unknown> = {}) => ({
    market_positions: [syntheticMarketPosition()],
    event_positions: [syntheticEventPosition()],
    cursor: '',
    ...overrides,
  });

  it('maps market and event positions to improvedbroccoli\'s units', () => {
    const p = parsePositionsPage(page());
    expect(p.markets).toEqual([
      {
        ticker: 'KXTEST-26JAN01-T50',
        exchangeIndex: 0,
        position: 1000,
        totalTraded: 4_200_000,
        marketExposure: 4_200_000,
        realizedPnl: 0,
        feesPaid: 123_456,
        lastUpdatedTs: Date.UTC(2026, 0, 1, 12) / 1000,
      },
    ]);
    expect(p.events).toEqual([
      { eventTicker: 'KXTEST-26JAN01', totalCost: 4_200_000, totalCostShares: 1000, eventExposure: 4_200_000, realizedPnl: 0, feesPaid: 123_456 },
    ]);
    expect(p.cursor).toBeNull();
  });

  it('keeps the sign: YES positive, NO negative, and 0 for a fully exited position', () => {
    const p = parsePositionsPage(
      page({
        market_positions: [
          syntheticMarketPosition({ position_fp: '-2.50' }),
          syntheticMarketPosition({ position_fp: '0.00' }),
        ],
      }),
    );
    expect(p.markets.map((m) => m.position)).toEqual([-250, 0]);
  });

  it('fails the whole read on a position it can\'t read, instead of skipping it (it would look like holding nothing)', () => {
    expect(() => parsePositionsPage(page({ market_positions: [syntheticMarketPosition({ position_fp: undefined })] }))).toThrow(TypeError);
    expect(() => parsePositionsPage(page({ market_positions: [syntheticMarketPosition({ position_fp: '1.234' })] }))).toThrow(TypeError);
    expect(() => parsePositionsPage(page({ market_positions: [syntheticMarketPosition({ ticker: undefined })] }))).toThrow(TypeError);
    expect(() => parsePositionsPage(page({ event_positions: ['x'] }))).toThrow(TypeError);
    expect(() => parsePositionsPage(page({ market_positions: undefined }))).toThrow(TypeError);
  });

  it('reads a position\'s shard as optional: null when absent or unusable, the position still read', () => {
    expect(parsePositionsPage(page({ market_positions: [syntheticMarketPosition({ exchange_index: 3 })] })).markets[0]!.exchangeIndex).toBe(3);
    for (const bad of [undefined, null]) {
      const p = parsePositionsPage(page({ market_positions: [syntheticMarketPosition({ exchange_index: bad })] }));
      expect(p.markets[0]).toMatchObject({ exchangeIndex: null, position: 1000 });
    }
    for (const bad of ['0', 1.5, Number.NaN]) {
      const warnings: string[] = [];
      const p = parsePositionsPage(page({ market_positions: [syntheticMarketPosition({ ticker: 'KXOWNED-1', exchange_index: bad })] }), (w) => warnings.push(w));
      expect(p.markets[0]!.exchangeIndex).toBeNull();
      expect(warnings.join('\n')).toMatch(/market_positions\[0\]/);
      expect(warnings.join('\n')).not.toMatch(/KXOWNED/);
    }
  });

  it('fails the read when the cursor is present but not text, and reads null, absent and empty as the last page', () => {
    expect(() => parsePositionsPage(page({ cursor: 5 }))).toThrow(TypeError);
    expect(() => parsePositionsPage(page({ cursor: {} }))).toThrow(TypeError);
    for (const cursor of [null, undefined, '']) expect(parsePositionsPage(page({ cursor })).cursor).toBeNull();
  });

  it('keeps the owner\'s tickers out of its messages', () => {
    const warnings: string[] = [];
    const err = (() => {
      try {
        parsePositionsPage(page({ market_positions: [syntheticMarketPosition({ ticker: 'KXOWNED-1', position_fp: 'x' })] }));
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err?.message).not.toContain('KXOWNED');
    parsePositionsPage(page({ market_positions: [syntheticMarketPosition({ ticker: 'KXOWNED-1', fees_paid_dollars: 'x' })] }), (w) => warnings.push(w));
    expect(warnings).toHaveLength(1);
    expect(warnings.join()).not.toContain('KXOWNED');
  });

  it('reports an unusable money field and doesn\'t store it', () => {
    const warnings: string[] = [];
    const p = parsePositionsPage(page({ market_positions: [syntheticMarketPosition({ market_exposure_dollars: '1.2345678' })] }), (w) => warnings.push(w));
    expect(p.markets[0]!.marketExposure).toBeNull();
    expect(p.markets[0]!.position).toBe(1000);
    expect(warnings).toHaveLength(1);
  });

  it('reads a null list as empty, and passes the cursor on', () => {
    const p = parsePositionsPage({ market_positions: null, event_positions: null, cursor: 'next' });
    expect(p).toEqual({ markets: [], events: [], cursor: 'next' });
  });
});

describe('holdsAny', () => {
  const held = (...fp: string[]) => ({
    markets: parsePositionsPage({ market_positions: fp.map((position_fp) => syntheticMarketPosition({ position_fp })), event_positions: [] }).markets,
    events: [],
  });

  it('is true when any market position is not 0, YES or NO', () => {
    expect(holdsAny(held('10.00'))).toBe(true);
    expect(holdsAny(held('-0.01'))).toBe(true);
    expect(holdsAny(held('0.00', '0.00', '2.00'))).toBe(true);
  });

  it('is false for no positions and for fully exited ones, which Kalshi lists with a position of 0', () => {
    expect(holdsAny({ markets: [], events: [] })).toBe(false);
    expect(holdsAny(held('0.00'))).toBe(false);
    expect(holdsAny(held('0.00', '0'))).toBe(false);
  });
});

describe('fee changes', () => {
  it('maps a series fee change, the multiplier as a plain decimal', () => {
    expect(parseSeriesFeeChange(syntheticSeriesFeeChange())).toEqual({
      id: 'fc-series-1',
      seriesTicker: 'KXTEST',
      feeType: 'quadratic_with_maker_fees',
      feeMultiplier: '0.5',
      scheduledTs: Date.UTC(2026, 1, 1) / 1000,
    });
    expect(parseSeriesFeeChange(syntheticSeriesFeeChange({ fee_multiplier: 2.5e-7 })).feeMultiplier).toBe('0.00000025');
  });

  it('skips a series change it can\'t read in full, and reports it', () => {
    const warnings: string[] = [];
    const list = [
      syntheticSeriesFeeChange({ id: 'a' }),
      syntheticSeriesFeeChange({ id: 'b', fee_multiplier: undefined }),
      syntheticSeriesFeeChange({ id: 'c', scheduled_ts: 'soon' }),
    ];
    const out = parseItems(list, 'series_fee_change_arr', parseSeriesFeeChange, (w) => warnings.push(w));
    expect(out.map((c) => c.id)).toEqual(['a']);
    expect(warnings).toHaveLength(2);
  });

  it('maps an event fee change, where null clears an override', () => {
    expect(parseEventFeeChange(syntheticEventFeeChange())).toEqual({
      id: 'fc-event-1',
      eventTicker: 'KXTEST-26JAN01',
      seriesTicker: 'KXTEST',
      feeTypeOverride: 'quadratic',
      feeMultiplierOverride: '0',
      scheduledTs: Date.UTC(2026, 1, 1) / 1000,
    });
    const cleared = parseEventFeeChange(syntheticEventFeeChange({ fee_type_override: null, fee_multiplier_override: null }));
    expect(cleared.feeTypeOverride).toBeNull();
    expect(cleared.feeMultiplierOverride).toBeNull();
  });

  it('refuses an event change whose override is absent or unusable, rather than read it as a clearing', () => {
    expect(() => parseEventFeeChange(syntheticEventFeeChange({ fee_multiplier_override: undefined }))).toThrow(TypeError);
    expect(() => parseEventFeeChange(syntheticEventFeeChange({ fee_multiplier_override: 'half' }))).toThrow(TypeError);
    expect(() => parseEventFeeChange(syntheticEventFeeChange({ fee_type_override: undefined }))).toThrow(TypeError);
    expect(() => parseEventFeeChange(syntheticEventFeeChange({ fee_type_override: 4 }))).toThrow(TypeError);
    // with the type override cleared, an absent or unusable multiplier must not make the pair read as both cleared
    expect(() => parseEventFeeChange(syntheticEventFeeChange({ fee_type_override: null, fee_multiplier_override: undefined }))).toThrow(TypeError);
    expect(() => parseEventFeeChange(syntheticEventFeeChange({ fee_type_override: null, fee_multiplier_override: 'half' }))).toThrow(TypeError);
  });

  it('refuses an event change with only one of the two overrides set, and skips it with a warning', () => {
    expect(() => parseEventFeeChange(syntheticEventFeeChange({ fee_type_override: null }))).toThrow(/only one/);
    expect(() => parseEventFeeChange(syntheticEventFeeChange({ fee_multiplier_override: null }))).toThrow(/only one/);
    const warnings: string[] = [];
    const out = parseItems(
      [
        syntheticEventFeeChange({ id: 'a' }),
        syntheticEventFeeChange({ id: 'b', fee_multiplier_override: null }),
        syntheticEventFeeChange({ id: 'c', fee_type_override: null, fee_multiplier_override: null }),
      ],
      'event_fee_changes',
      parseEventFeeChange,
      (w) => warnings.push(w),
    );
    expect(out.map((c) => c.id)).toEqual(['a', 'c']);
    expect(warnings).toHaveLength(1);
  });
});

describe('incentive programmes', () => {
  it('maps a programme, its rewards in money\'s $0.000001 units', () => {
    expect(parseIncentiveProgram(syntheticIncentiveProgram({ max_reward_per_account: 10_000, event_ticker: 'KXTEST-26JAN01' }))).toEqual({
      id: 'inc-1',
      marketId: 'mkt-1',
      marketTicker: 'KXTEST-26JAN01-T50',
      seriesTicker: null,
      eventTicker: 'KXTEST-26JAN01',
      incentiveType: 'liquidity',
      incentiveDescription: 'Synthetic liquidity programme',
      startTs: Date.UTC(2026, 0, 1) / 1000,
      endTs: Date.UTC(2026, 0, 8) / 1000,
      periodReward: 250_000_000, // 2,500,000 centi-cents ($0.0001) is $250, which is 250,000,000 money units
      paidOut: false,
      discountFactorBps: 5000,
      targetSize: 30_000,
      maxRewardPerAccount: 1_000_000, // 10,000 centi-cents is $1
    });
  });

  it('reads the optional fields as null when absent or null', () => {
    const p = parseIncentiveProgram(syntheticIncentiveProgram({ discount_factor_bps: null, target_size_fp: null }));
    expect(p.discountFactorBps).toBeNull();
    expect(p.targetSize).toBeNull();
    expect(p.maxRewardPerAccount).toBeNull();
  });

  it('reports an unusable reward and doesn\'t store it', () => {
    const warnings: string[] = [];
    const p = parseIncentiveProgram(syntheticIncentiveProgram({ period_reward: '250' }), (w) => warnings.push(w));
    expect(p.periodReward).toBeNull();
    expect(warnings).toHaveLength(1);
  });

  it('reports a reward too large for a safe integer once converted, and doesn\'t store it', () => {
    const warnings: string[] = [];
    const p = parseIncentiveProgram(syntheticIncentiveProgram({ period_reward: Number.MAX_SAFE_INTEGER, max_reward_per_account: 5 }), (w) => warnings.push(w));
    expect(p.periodReward).toBeNull();
    expect(p.maxRewardPerAccount).toBe(500);
    expect(warnings).toHaveLength(1);
  });

  it('requires an id and a market ticker', () => {
    expect(() => parseIncentiveProgram(syntheticIncentiveProgram({ id: undefined }))).toThrow(TypeError);
    expect(() => parseIncentiveProgram(syntheticIncentiveProgram({ market_ticker: '' }))).toThrow(TypeError);
  });
});

describe('a page whose cursor has another name', () => {
  it('reads the cursor from the key it is given', () => {
    const raw = { incentive_programs: [syntheticIncentiveProgram()], next_cursor: 'n1', cursor: 'wrong' };
    expect(parsePage(raw, 'incentive_programs', parseIncentiveProgram, undefined, 'next_cursor').cursor).toBe('n1');
    expect(parsePage({ incentive_programs: [], next_cursor: '' }, 'incentive_programs', parseIncentiveProgram, undefined, 'next_cursor').cursor).toBeNull();
  });
});
