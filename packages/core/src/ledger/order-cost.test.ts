import { describe, expect, it } from 'vitest';
import { parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import type { EventFeeChange, KalshiEvent, Series, SeriesFeeChange } from '../kalshi/types';
import { CENT_GRID, CHANGE_MARGIN, feeBound, type Fee, type FeeInputs } from '../pricing/fees';
import { largestMultiplierSince, maxOrderCost, maxOrderFee, paidLimit, worstFeePrice, type FeePair } from './order-cost';

// SYNTHETIC values only. Units: prices in $0.0001, counts in 0.01 contracts, money in $0.000001.

const dec = (text: string): ExactDecimal => {
  const d = parseExactDecimal(text);
  if (d === null) throw new Error(`bad test decimal ${text}`);
  return d;
};

const ONE_CONTRACT = 100;

describe('paidLimit', () => {
  it('is the yes price for a bid and $1 less it for an ask', () => {
    expect(paidLimit('bid', 3000)).toBe(3000);
    expect(paidLimit('ask', 3000)).toBe(7000);
    expect(paidLimit('bid', 1)).toBe(1);
    expect(paidLimit('ask', 1)).toBe(9999);
    expect(paidLimit('bid', 9999)).toBe(9999);
    expect(paidLimit('ask', 9999)).toBe(1);
    expect(paidLimit('bid', 5000)).toBe(5000);
    expect(paidLimit('ask', 5000)).toBe(5000);
  });
});

describe('maxOrderCost', () => {
  it('is the paid limit times the count, for both sides', () => {
    expect(maxOrderCost('bid', 3000, 250)).toBe(750_000);
    expect(maxOrderCost('ask', 3000, 250)).toBe(1_750_000);
    expect(maxOrderCost('bid', 5000, ONE_CONTRACT)).toBe(500_000);
    expect(maxOrderCost('ask', 5000, ONE_CONTRACT)).toBe(500_000);
  });

  it('takes the extremes: prices 1 and 9999, a count of 1', () => {
    expect(maxOrderCost('bid', 1, 1)).toBe(1);
    expect(maxOrderCost('ask', 1, 1)).toBe(9999);
    expect(maxOrderCost('bid', 9999, 1)).toBe(9999);
    expect(maxOrderCost('ask', 9999, 1)).toBe(1);
    expect(maxOrderCost('bid', 9999, 100)).toBe(999_900);
  });

  it('accepts the largest safe product and refuses one beyond it', () => {
    expect(maxOrderCost('bid', 1, Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => maxOrderCost('bid', 2, Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
    expect(() => maxOrderCost('ask', 1, Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
    expect(maxOrderCost('ask', 9999, Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => maxOrderCost('bid', 9999, 2 ** 53)).toThrow(RangeError);
  });

  it('refuses a cost of exactly 2^53, the first beyond a safe integer', () => {
    // the count is a safe integer, and 2 x 2^52 = 2^53 is exactly representable, one above the largest safe integer
    expect(() => maxOrderCost('bid', 2, 2 ** 52)).toThrow(RangeError);
    expect(() => maxOrderCost('ask', 9998, 2 ** 52)).toThrow(RangeError);
    expect(maxOrderCost('bid', 2, 2 ** 52 - 1)).toBe(2 ** 53 - 2);
  });

  it.each([0, 10_000, -1, -5000, 10_001, 0.5, 5000.5, Number.NaN, Infinity, -Infinity])('refuses a price of %s', (price) => {
    expect(() => maxOrderCost('bid', price, 100)).toThrow(RangeError);
    expect(() => maxOrderCost('ask', price, 100)).toThrow(RangeError);
  });

  it.each([0, -1, -100, 0.5, 1.5, Number.NaN, Infinity, -Infinity])('refuses a count of %s', (count) => {
    expect(() => maxOrderCost('bid', 5000, count)).toThrow(RangeError);
    expect(() => maxOrderCost('ask', 5000, count)).toThrow(RangeError);
  });
});

describe('worstFeePrice', () => {
  it('is the paid limit below 50 cents', () => {
    expect(worstFeePrice('bid', 4999)).toBe(4999);
    expect(worstFeePrice('bid', 1)).toBe(1);
    expect(worstFeePrice('ask', 5001)).toBe(4999);
    expect(worstFeePrice('ask', 9999)).toBe(1);
  });

  it('is 50 cents at 50 cents', () => {
    expect(worstFeePrice('bid', 5000)).toBe(5000);
    expect(worstFeePrice('ask', 5000)).toBe(5000);
  });

  it('is 50 cents above it, not the limit', () => {
    expect(worstFeePrice('bid', 5001)).toBe(5000);
    expect(worstFeePrice('bid', 9999)).toBe(5000);
    expect(worstFeePrice('ask', 4999)).toBe(5000);
    expect(worstFeePrice('ask', 1)).toBe(5000);
  });
});

// ---- largestMultiplierSince -------------------------------------------------------------------------------------------

const EV = 'EV';
const SER = 'SER';
const FROM = 1000;
const START = FROM - CHANGE_MARGIN; // 940: the time the values are taken from
const FUTURE = 1_000_000_000_000;

const q = (multiplier: string): FeePair => ({ feeType: 'quadratic', multiplier });
const NONE: FeePair = { feeType: null, multiplier: null };

interface ChangeAt {
  at: number;
  pair: FeePair;
  /** The event or series ticker the change belongs to; the test's own when omitted. */
  of?: string;
}

interface Spec {
  eventRow?: FeePair;
  eventChanges?: ChangeAt[];
  seriesRow?: FeePair;
  seriesChanges?: ChangeAt[];
  /** When the event row was read (Unix seconds): 900 unless given, a time before every change the tests put after the start. */
  eventReadAt?: number;
  /** The same for the series row. */
  seriesReadAt?: number;
}

/** Hand-built inputs for event EV of series SER. Defaults: an override of 0.05 in force, a series fee of 0.03, no changes. */
function inputsOf(s: Spec = {}): FeeInputs {
  const eventRow = s.eventRow ?? q('0.05');
  const seriesRow = s.seriesRow ?? q('0.03');
  const event = {
    eventTicker: EV,
    seriesTicker: SER,
    feeTypeOverride: eventRow.feeType,
    feeMultiplierOverride: eventRow.multiplier,
  } as KalshiEvent;
  const series = { ticker: SER, feeType: seriesRow.feeType, feeMultiplier: seriesRow.multiplier } as Series;
  const eventChanges = (s.eventChanges ?? []).map(
    (c, i): EventFeeChange => ({
      id: `e${i}`,
      eventTicker: c.of ?? EV,
      seriesTicker: SER,
      feeTypeOverride: c.pair.feeType,
      feeMultiplierOverride: c.pair.multiplier,
      scheduledTs: c.at,
    }),
  );
  const seriesChanges = (s.seriesChanges ?? []).map(
    (c, i): SeriesFeeChange => ({
      id: `s${i}`,
      seriesTicker: c.of ?? SER,
      feeType: c.pair.feeType as string,
      feeMultiplier: c.pair.multiplier as string,
      scheduledTs: c.at,
    }),
  );
  return {
    now: 2_000,
    event: { value: event, readAt: s.eventReadAt ?? 900 },
    series: { value: series, readAt: s.seriesReadAt ?? 900 },
    eventFeeChanges: { value: { changes: eventChanges, skipped: 0 }, readAt: 900 },
    seriesFeeChanges: { value: { changes: seriesChanges, skipped: 0 }, readAt: 900 },
    updates: [],
  };
}

const feeOf = (multiplier: string): Fee => ({ feeType: 'quadratic', multiplier: dec(multiplier), source: 'series', scheduled: [] });

/** The largest multiplier since FROM for a spec, with a fee in force of `fee` (0 unless given). */
const since = (spec: Spec, fee = '0', from = FROM): ExactDecimal | undefined => largestMultiplierSince(inputsOf(spec), feeOf(fee), from);

/** Pairs a level can't price. */
const UNPRICED: Array<[string, FeePair]> = [
  ['flat type', { feeType: 'flat', multiplier: '0.01' }],
  ['unknown type', { feeType: 'mystery', multiplier: '0.01' }],
  ['empty type', { feeType: '', multiplier: '0.01' }],
  ['a type that starts with a type improvedbroccoli prices', { feeType: 'quadratic_with_taker_fees', multiplier: '0.01' }],
  ['a type that is a priced one plus a suffix', { feeType: 'quadratic ', multiplier: '0.01' }],
  ['a priced type in another case', { feeType: 'Quadratic', multiplier: '0.01' }],
  ['unreadable multiplier abc', q('abc')],
  ['empty multiplier', q('')],
  ['exponent multiplier', q('1e-2')],
  ['plus sign', q('+0.5')],
  ['leading space', q(' 0.5')],
  ['trailing space', q('0.5 ')],
  ['no leading digit', q('.5')],
  ['no trailing digit', q('5.')],
  ['negative', q('-0.5')],
  ['negative whole', q('-1')],
];

/** The same, for the event's level, which can also hold a half pair. */
const EVENT_UNPRICED: Array<[string, FeePair]> = [
  ...UNPRICED,
  ['type only', { feeType: 'quadratic', multiplier: null }],
  ['multiplier only', { feeType: null, multiplier: '0.5' }],
];

describe('largestMultiplierSince', () => {
  describe('with no changes', () => {
    it('is the event row when it is larger than the fee in force', () => {
      expect(since({ eventRow: q('0.5') }, '0.07')).toEqual(dec('0.5'));
    });

    it('is the fee in force when it is larger than the row', () => {
      expect(since({ eventRow: q('0.5') }, '0.9')).toEqual(dec('0.9'));
      expect(since({ eventRow: q('0.05') }, '0.07')).toEqual(dec('0.07'));
    });

    it('keeps the fee in force when the row is equal, whatever its scale', () => {
      expect(since({ eventRow: q('0.070') }, '0.07')).toEqual({ units: 7n, scale: 2 });
      expect(since({ eventRow: q('0.07') }, '0.070')).toEqual({ units: 70n, scale: 3 });
      expect(since({ eventRow: q('1.0') }, '1')).toEqual({ units: 1n, scale: 0 });
    });

    it('ignores the series, priced or not, while the event override is in force', () => {
      expect(since({ eventRow: q('0.5'), seriesRow: q('0.9') }, '0.07')).toEqual(dec('0.5'));
      expect(since({ eventRow: q('0.5'), seriesRow: { feeType: 'flat', multiplier: '9' } }, '0.07')).toEqual(dec('0.5'));
      expect(since({ eventRow: q('0.5'), seriesRow: q('x') }, '0.07')).toEqual(dec('0.5'));
    });

    it('accepts a zero multiplier, which is the largest only when the fee in force is zero too', () => {
      expect(since({ eventRow: q('0') }, '0.07')).toEqual(dec('0.07'));
      expect(since({ eventRow: q('0') }, '0')).toEqual({ units: 0n, scale: 0 });
      expect(since({ eventRow: q('0.0') }, '0')).toEqual({ units: 0n, scale: 0 });
      expect(since({ eventRow: q('0.0') }, '0.0')).toEqual({ units: 0n, scale: 1 });
    });

    it('prices every type improvedbroccoli prices', () => {
      expect(since({ eventRow: { feeType: 'quadratic_with_maker_fees', multiplier: '0.5' } }, '0.07')).toEqual(dec('0.5'));
      expect(since({ eventRow: { feeType: 'quadratic_with_combo_maker_fees', multiplier: '0.5' } }, '0.07')).toEqual(dec('0.5'));
    });
  });

  describe('the start, a minute before the time given', () => {
    it('counts a change exactly at the start as at or before it', () => {
      expect(since({ eventChanges: [{ at: START, pair: q('0.9') }] })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [{ at: START, pair: q('0.01') }] })).toEqual(dec('0.05'));
    });

    it('counts a change a second after the start as after it: with none before it and the row read at or after it, the start is unknown', () => {
      expect(since({ eventChanges: [{ at: START + 1, pair: q('0.9') }], eventReadAt: START + 1 })).toBeUndefined();
      expect(since({ eventChanges: [{ at: START + 1, pair: q('0.01') }], eventReadAt: START + 1 })).toBeUndefined();
      expect(since({ eventChanges: [{ at: START + 1, pair: q('0.9') }], eventReadAt: FROM })).toBeUndefined();
    });

    it('counts a change a second after the start, still to come when the row was read, with the row', () => {
      // read at the start: the change is to come, so the row holds the value at the start
      expect(since({ eventChanges: [{ at: START + 1, pair: q('0.9') }], eventReadAt: START })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [{ at: START + 1, pair: q('0.01') }], eventReadAt: START })).toEqual(dec('0.05'));
      expect(since({ eventChanges: [{ at: START + 1, pair: q('0.9') }] })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [{ at: START + 1, pair: q('0.01') }] })).toEqual(dec('0.05'));
    });

    it('counts a change a second before the start as at or before it', () => {
      expect(since({ eventChanges: [{ at: START - 1, pair: q('0.9') }] })).toEqual(dec('0.9'));
    });

    it('takes the minute from the time given, not from a fixed time', () => {
      expect(since({ eventChanges: [{ at: 4940, pair: q('0.9') }] }, '0', 5000)).toEqual(dec('0.9'));
      expect(since({ eventChanges: [{ at: 4941, pair: q('0.9') }], eventReadAt: 4941 }, '0', 5000)).toBeUndefined();
      expect(since({ eventChanges: [{ at: 4941, pair: q('0.9') }], eventReadAt: 4940 }, '0', 5000)).toEqual(dec('0.9'));
      expect(since({ eventChanges: [{ at: 40, pair: q('0.9') }] }, '0', 100)).toEqual(dec('0.9'));
      expect(since({ eventChanges: [{ at: 41, pair: q('0.9') }], eventReadAt: 41 }, '0', 100)).toBeUndefined();
      expect(since({ eventChanges: [{ at: 41, pair: q('0.9') }], eventReadAt: 40 }, '0', 100)).toEqual(dec('0.9'));
    });

    it('counts a change after the start together with one before it', () => {
      expect(
        since({
          eventChanges: [
            { at: START - 1, pair: q('0.1') },
            { at: START + 1, pair: q('0.9') },
          ],
        }),
      ).toEqual(dec('0.9'));
      expect(
        since({
          eventChanges: [
            { at: START, pair: q('0.1') },
            { at: START + 1, pair: q('0.9') },
          ],
        }),
      ).toEqual(dec('0.9'));
    });

    it('does not count a change older than the one at the start', () => {
      expect(
        since({
          eventChanges: [
            { at: START, pair: q('0.3') },
            { at: START - 1, pair: q('0.99') },
          ],
        }),
      ).toEqual(dec('0.3'));
      expect(
        since({
          eventChanges: [
            { at: START - 1, pair: q('0.99') },
            { at: START, pair: q('0.3') },
          ],
        }),
      ).toEqual(dec('0.3'));
    });
  });

  describe('changes before the start', () => {
    it('counts every change at the latest time before it', () => {
      const at = 930;
      expect(
        since({
          eventChanges: [
            { at, pair: q('0.3') },
            { at, pair: q('0.8') },
            { at: 920, pair: q('0.99') },
          ],
        }),
      ).toEqual(dec('0.8'));
      expect(
        since({
          eventChanges: [
            { at, pair: q('0.8') },
            { at, pair: q('0.3') },
            { at: 920, pair: q('0.99') },
          ],
        }),
      ).toEqual(dec('0.8'));
      expect(
        since({
          eventChanges: [
            { at: 920, pair: q('0.99') },
            { at, pair: q('0.3') },
            { at, pair: q('0.8') },
            { at, pair: q('0.4') },
          ],
        }),
      ).toEqual(dec('0.8'));
    });

    it('does not count one at an older time, however large', () => {
      expect(
        since({
          eventChanges: [
            { at: 920, pair: q('0.99') },
            { at: 930, pair: q('0.3') },
          ],
        }),
      ).toEqual(dec('0.3'));
      expect(
        since({
          eventChanges: [
            { at: 930, pair: q('0.3') },
            { at: 900, pair: q('0.99') },
            { at: 920, pair: q('0.98') },
          ],
        }),
      ).toEqual(dec('0.3'));
    });

    it('counts the row as well, when it is larger than the change that replaced it (the row may lag its list)', () => {
      expect(since({ eventRow: q('0.9'), eventChanges: [{ at: 900, pair: q('0.1') }] })).toEqual(dec('0.9'));
    });

    it('counts a change that is smaller than the row and the fee in force for nothing', () => {
      expect(since({ eventRow: q('0.5'), eventChanges: [{ at: 900, pair: q('0.1') }] }, '0.2')).toEqual(dec('0.5'));
      expect(since({ eventRow: q('0.5'), eventChanges: [{ at: 900, pair: q('0.1') }] }, '0.7')).toEqual(dec('0.7'));
    });

    it('is undefined when a change at the latest time cannot be priced, even if another there can', () => {
      expect(
        since({
          eventChanges: [
            { at: 930, pair: q('0.3') },
            { at: 930, pair: { feeType: 'flat', multiplier: '0.01' } },
          ],
        }),
      ).toBeUndefined();
      expect(
        since({
          eventChanges: [
            { at: 930, pair: { feeType: 'flat', multiplier: '0.01' } },
            { at: 930, pair: q('0.3') },
          ],
        }),
      ).toBeUndefined();
    });

    it('does not mind an unpriceable change older than the latest time', () => {
      expect(
        since({
          eventChanges: [
            { at: 900, pair: { feeType: 'flat', multiplier: '0.01' } },
            { at: 930, pair: q('0.3') },
          ],
        }),
      ).toEqual(dec('0.3'));
      expect(
        since({
          eventChanges: [
            { at: 930, pair: q('0.3') },
            { at: 900, pair: q('abc') },
          ],
        }),
      ).toEqual(dec('0.3'));
    });
  });

  describe('changes after the start', () => {
    const before = { at: 900, pair: q('0.1') };

    it('is a larger one', () => {
      expect(since({ eventChanges: [before, { at: START + 1, pair: q('0.9') }] })).toEqual(dec('0.9'));
    });

    it('is the row or the fee in force when the change is smaller', () => {
      expect(since({ eventRow: q('0.5'), eventChanges: [before, { at: START + 1, pair: q('0.2') }] })).toEqual(dec('0.5'));
      expect(since({ eventRow: q('0.5'), eventChanges: [before, { at: START + 1, pair: q('0.2') }] }, '0.6')).toEqual(dec('0.6'));
    });

    it('keeps the first when one is equal, whatever its scale', () => {
      expect(since({ eventRow: q('0.5'), eventChanges: [before, { at: START + 1, pair: q('0.500') }] })).toEqual({ units: 5n, scale: 1 });
      expect(since({ eventRow: q('0.500'), eventChanges: [before, { at: START + 1, pair: q('0.5') }] })).toEqual({ units: 500n, scale: 3 });
      expect(since({ eventRow: q('0.1'), eventChanges: [before, { at: START + 1, pair: q('0.100') }] })).toEqual({ units: 1n, scale: 1 });
      expect(since({ eventRow: q('0.1'), eventChanges: [before, { at: START + 1, pair: q('0.5') }, { at: START + 2, pair: q('0.50') }] })).toEqual({
        units: 5n,
        scale: 1,
      });
      expect(since({ eventRow: q('0.1'), eventChanges: [before, { at: START + 1, pair: q('0.50') }, { at: START + 2, pair: q('0.5') }] })).toEqual({
        units: 50n,
        scale: 2,
      });
    });

    it('takes the largest of several, wherever it is', () => {
      const at = (n: number, m: string): ChangeAt => ({ at: START + n, pair: q(m) });
      expect(since({ eventChanges: [before, at(1, '0.2'), at(2, '0.9'), at(3, '0.3')] })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [before, at(1, '0.9'), at(2, '0.2'), at(3, '0.3')] })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [before, at(1, '0.2'), at(2, '0.3'), at(3, '0.9')] })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [at(3, '0.9'), at(1, '0.2'), before] })).toEqual(dec('0.9'));
    });

    it('counts a change that is still to come', () => {
      expect(since({ eventChanges: [before, { at: FUTURE, pair: q('0.9') }] })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [before, { at: FUTURE, pair: q('0.01') }] })).toEqual(dec('0.1'));
      expect(since({ eventChanges: [before, { at: FUTURE, pair: q('0.01') }] }, '0.7')).toEqual(dec('0.7'));
      expect(since({ eventChanges: [before, { at: FROM + 1, pair: q('0.9') }] })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [before, { at: FROM, pair: q('0.9') }] })).toEqual(dec('0.9'));
    });

    it('is undefined for a future change that cannot be priced', () => {
      expect(since({ eventChanges: [before, { at: FUTURE, pair: { feeType: 'flat', multiplier: '0.01' } }] })).toBeUndefined();
    });

    it('is undefined for one change after the start that cannot be priced, even when smaller than the rest', () => {
      expect(since({ eventChanges: [before, { at: START + 1, pair: q('x') }] }, '0.9')).toBeUndefined();
    });

    it('prices a future change alone: the row holds the value at the start, and the change may come', () => {
      expect(since({ eventChanges: [{ at: FUTURE, pair: q('0.9') }] })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [{ at: FUTURE, pair: q('0.01') }] })).toEqual(dec('0.05'));
      expect(since({ eventChanges: [{ at: FUTURE, pair: q('0.01') }] }, '0.7')).toEqual(dec('0.7'));
    });

    it('is undefined for a change between the start and the row\'s read, alone: the start is unknown', () => {
      expect(since({ eventChanges: [{ at: START + 10, pair: q('0.9') }], eventReadAt: START + 20 })).toBeUndefined();
    });

    it('is undefined for a past change after the start next to a future one, with none at or before the start', () => {
      expect(since({ eventChanges: [{ at: START + 10, pair: q('0.9') }, { at: FUTURE, pair: q('0.1') }], eventReadAt: START + 20 })).toBeUndefined();
    });
  });

  describe('the fee in force', () => {
    it('counts, when larger than every value listed', () => {
      expect(since({ eventRow: q('0.1'), eventChanges: [{ at: 900, pair: q('0.2') }, { at: START + 1, pair: q('0.3') }, { at: FUTURE, pair: q('0.4') }] }, '0.95')).toEqual(
        dec('0.95'),
      );
      expect(since({ eventRow: NONE, seriesRow: q('0.1'), seriesChanges: [{ at: 900, pair: q('0.2') }] }, '0.95')).toEqual(dec('0.95'));
    });

    it('is the fee in force object itself, not a copy at another scale', () => {
      expect(since({ eventRow: q('0.07') }, '0.0700')).toEqual({ units: 700n, scale: 4 });
    });
  });

  describe('when the event has no override', () => {
    it('counts the series row when it is larger than the fee in force', () => {
      expect(since({ eventRow: NONE, seriesRow: q('0.3') }, '0.07')).toEqual(dec('0.3'));
    });

    it('keeps the fee in force when the series row is smaller or equal', () => {
      expect(since({ eventRow: NONE, seriesRow: q('0.01') }, '0.07')).toEqual(dec('0.07'));
      expect(since({ eventRow: NONE, seriesRow: q('0.070') }, '0.07')).toEqual({ units: 7n, scale: 2 });
      expect(since({ eventRow: NONE, seriesRow: q('0.07') }, '0.070')).toEqual({ units: 70n, scale: 3 });
    });

    it('prices the series by every type improvedbroccoli prices, and accepts a zero', () => {
      expect(since({ eventRow: NONE, seriesRow: { feeType: 'quadratic_with_maker_fees', multiplier: '0.9' } }, '0.07')).toEqual(dec('0.9'));
      expect(since({ eventRow: NONE, seriesRow: { feeType: 'quadratic_with_combo_maker_fees', multiplier: '0.9' } }, '0.07')).toEqual(dec('0.9'));
      expect(since({ eventRow: NONE, seriesRow: q('0') }, '0.07')).toEqual(dec('0.07'));
      expect(since({ eventRow: NONE, seriesRow: q('0') }, '0')).toEqual({ units: 0n, scale: 0 });
    });

    it.each(UNPRICED)('is undefined when the series row is unpriced: %s', (_name, pair) => {
      expect(since({ eventRow: NONE, seriesRow: pair }, '0.9')).toBeUndefined();
    });

    it('counts the series when the event row clears the override, whatever the changes', () => {
      expect(since({ eventRow: NONE, seriesRow: q('0.9') }, '0.07')).toEqual(dec('0.9'));
    });

    it('counts the series when the override in force at the start is cleared by a change', () => {
      expect(since({ eventRow: q('0.5'), eventChanges: [{ at: 900, pair: NONE }], seriesRow: q('0.9') })).toEqual(dec('0.9'));
      expect(since({ eventRow: q('0.5'), eventChanges: [{ at: START, pair: NONE }], seriesRow: q('0.9') })).toEqual(dec('0.9'));
      expect(since({ eventRow: q('0.5'), eventChanges: [{ at: 900, pair: NONE }], seriesRow: q('0.1') })).toEqual(dec('0.5'));
    });

    it('counts the series when a change after the start clears the override', () => {
      const before = { at: 900, pair: q('0.5') };
      expect(since({ eventChanges: [before, { at: START + 1, pair: NONE }], seriesRow: q('0.9') })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [before, { at: FUTURE, pair: NONE }], seriesRow: q('0.9') })).toEqual(dec('0.9'));
      expect(since({ eventChanges: [before, { at: FUTURE, pair: NONE }], seriesRow: q('0.01') })).toEqual(dec('0.5'));
      expect(since({ eventChanges: [before, { at: FUTURE, pair: NONE }], seriesRow: { feeType: 'flat', multiplier: '1' } })).toBeUndefined();
    });

    it('counts the series when one of several changes at the latest time clears the override', () => {
      expect(
        since({
          eventChanges: [
            { at: 930, pair: q('0.5') },
            { at: 930, pair: NONE },
          ],
          seriesRow: q('0.9'),
        }),
      ).toEqual(dec('0.9'));
    });

    it('does not count the series when the clearing change is older than the one at the start', () => {
      expect(
        since({
          eventRow: q('0.5'),
          eventChanges: [
            { at: 900, pair: NONE },
            { at: 930, pair: q('0.4') },
          ],
          seriesRow: { feeType: 'flat', multiplier: '9' },
        }),
      ).toEqual(dec('0.5'));
      expect(
        since({
          eventRow: q('0.5'),
          eventChanges: [
            { at: 900, pair: NONE },
            { at: 930, pair: q('0.4') },
          ],
          seriesRow: q('0.99'),
        }),
      ).toEqual(dec('0.5'));
    });

    describe('the series changes', () => {
      const none = { eventRow: NONE } as const;
      const row = q('0.1');

      it('counts every change at the latest time at or before the start, and every one after, with the row', () => {
        expect(
          since({
            ...none,
            seriesRow: row,
            seriesChanges: [
              { at: 900, pair: q('0.2') },
              { at: 930, pair: q('0.4') },
              { at: 930, pair: q('0.3') },
              { at: 920, pair: q('0.99') },
            ],
          }),
        ).toEqual(dec('0.4'));
        expect(
          since({
            ...none,
            seriesRow: row,
            seriesChanges: [
              { at: 930, pair: q('0.3') },
              { at: START + 1, pair: q('0.6') },
              { at: 930, pair: q('0.4') },
              { at: FUTURE, pair: q('0.5') },
            ],
          }),
        ).toEqual(dec('0.6'));
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: 930, pair: q('0.3') }, { at: FUTURE, pair: q('0.7') }] })).toEqual(dec('0.7'));
        expect(since({ ...none, seriesRow: q('0.9'), seriesChanges: [{ at: 930, pair: q('0.3') }] })).toEqual(dec('0.9'));
      });

      it('takes the change exactly at the start as at or before it, and one a second after it as after', () => {
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: START, pair: q('0.8') }] })).toEqual(dec('0.8'));
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: START - 1, pair: q('0.8') }] })).toEqual(dec('0.8'));
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: START + 1, pair: q('0.8') }], seriesReadAt: START + 1 })).toBeUndefined();
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: START + 1, pair: q('0.8') }, { at: START, pair: q('0.2') }] })).toEqual(dec('0.8'));
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: 4940, pair: q('0.8') }] }, '0', 5000)).toEqual(dec('0.8'));
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: 4941, pair: q('0.8') }], seriesReadAt: 4941 }, '0', 5000)).toBeUndefined();
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: 4941, pair: q('0.8') }], seriesReadAt: 4940 }, '0', 5000)).toEqual(dec('0.8'));
        // one still to come when the row was read: the row holds the value at the start
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: START + 1, pair: q('0.05') }] })).toEqual(dec('0.1'));
      });

      it('does not count a change older than the latest one at or before the start', () => {
        expect(
          since({
            ...none,
            seriesRow: row,
            seriesChanges: [
              { at: 900, pair: q('0.99') },
              { at: START, pair: q('0.3') },
            ],
          }),
        ).toEqual(dec('0.3'));
        expect(
          since({
            ...none,
            seriesRow: row,
            seriesChanges: [
              { at: 900, pair: { feeType: 'flat', multiplier: '1' } },
              { at: 930, pair: q('0.3') },
            ],
          }),
        ).toEqual(dec('0.3'));
      });

      it('is undefined for a change at the latest time or after the start that cannot be priced', () => {
        for (const [name, pair] of UNPRICED) {
          expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: 930, pair }] }, '0.9'), `at ${name}`).toBeUndefined();
          expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: 900, pair: q('0.2') }, { at: START + 1, pair }] }, '0.9'), `after ${name}`).toBeUndefined();
          expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: 900, pair: q('0.2') }, { at: FUTURE, pair }] }, '0.9'), `future ${name}`).toBeUndefined();
        }
      });

      it('is undefined for a change after the start, past when the row was read, and none at or before it', () => {
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: START + 1, pair: q('0.2') }], seriesReadAt: START + 1 }, '0.9')).toBeUndefined();
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: START + 1, pair: q('0.2') }], seriesReadAt: FROM }, '0.9')).toBeUndefined();
      });

      it('prices a change after the start still to come when the row was read, with the row, and none at or before it', () => {
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: FUTURE, pair: q('0.2') }] }, '0')).toEqual(dec('0.2'));
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: FUTURE, pair: q('0.05') }] }, '0')).toEqual(dec('0.1'));
        expect(since({ ...none, seriesRow: row, seriesChanges: [{ at: FUTURE, pair: q('0.2') }] }, '0.9')).toEqual(dec('0.9'));
      });

      it('is not looked at while the event override is in force throughout', () => {
        const flat = { feeType: 'flat', multiplier: '1' };
        expect(since({ eventRow: q('0.5'), seriesRow: row, seriesChanges: [{ at: START + 1, pair: flat }] })).toEqual(dec('0.5'));
        expect(since({ eventRow: q('0.5'), seriesRow: row, seriesChanges: [{ at: FUTURE, pair: q('0.99') }] })).toEqual(dec('0.5'));
        expect(since({ eventRow: q('0.5'), seriesRow: row, seriesChanges: [{ at: 930, pair: flat }] })).toEqual(dec('0.5'));
      });

      it('is undefined for the series with an event override cleared, whichever level has the unknown start', () => {
        // the event's start is known, the series' is not
        expect(
          since({
            eventRow: q('0.5'),
            eventChanges: [{ at: 900, pair: NONE }],
            seriesRow: row,
            seriesChanges: [{ at: START + 5, pair: q('0.2') }],
            seriesReadAt: START + 5,
          }),
        ).toBeUndefined();
        // the same with the series' change still to come when its row was read: priced
        expect(
          since({ eventRow: q('0.5'), eventChanges: [{ at: 900, pair: NONE }], seriesRow: row, seriesChanges: [{ at: START + 5, pair: q('0.2') }] }),
        ).toEqual(dec('0.5'));
        // the series' start is known, the event's is not
        expect(
          since({
            eventRow: q('0.5'),
            eventChanges: [{ at: START + 5, pair: NONE }],
            eventReadAt: START + 5,
            seriesRow: row,
            seriesChanges: [{ at: 900, pair: q('0.2') }],
          }),
        ).toBeUndefined();
      });
    });
  });

  describe('a value that cannot be priced on the event level', () => {
    it.each(EVENT_UNPRICED)('is undefined as the row: %s', (_name, pair) => {
      expect(since({ eventRow: pair }, '0.9')).toBeUndefined();
    });

    it.each(EVENT_UNPRICED)('is undefined as the change in force: %s', (_name, pair) => {
      expect(since({ eventChanges: [{ at: 900, pair }] }, '0.9')).toBeUndefined();
      expect(since({ eventChanges: [{ at: START, pair }] }, '0.9')).toBeUndefined();
    });

    it.each(EVENT_UNPRICED)('is undefined as a change after the start: %s', (_name, pair) => {
      expect(since({ eventChanges: [{ at: 900, pair: q('0.1') }, { at: START + 1, pair }] }, '0.9')).toBeUndefined();
      expect(since({ eventChanges: [{ at: 900, pair: q('0.1') }, { at: FUTURE, pair }] }, '0.9')).toBeUndefined();
    });

    it('is undefined for a row that is one-sided even with a series fee that would do', () => {
      expect(since({ eventRow: { feeType: 'quadratic', multiplier: null }, seriesRow: q('0.5') }, '0.07')).toBeUndefined();
      expect(since({ eventRow: { feeType: null, multiplier: '0.5' }, seriesRow: q('0.5') }, '0.07')).toBeUndefined();
    });

    it('is undefined for a one-sided change in force at the start or after it', () => {
      expect(since({ eventChanges: [{ at: 900, pair: { feeType: null, multiplier: '0.5' } }] })).toBeUndefined();
      expect(since({ eventChanges: [{ at: 900, pair: q('0.1') }, { at: START + 1, pair: { feeType: 'quadratic', multiplier: null } }] })).toBeUndefined();
    });

    it('does not mind an older change that is unpriced', () => {
      expect(since({ eventChanges: [{ at: 800, pair: { feeType: 'flat', multiplier: '1' } }, { at: 900, pair: q('0.1') }] })).toEqual(dec('0.1'));
      expect(since({ eventChanges: [{ at: 800, pair: { feeType: null, multiplier: '1' } }, { at: 900, pair: q('0.1') }] })).toEqual(dec('0.1'));
    });
  });

  describe('changes for another event or series', () => {
    it('ignores an event change for another event, even an unpriced or larger one', () => {
      expect(since({ eventRow: q('0.5'), eventChanges: [{ at: 930, pair: q('0.99'), of: 'OTHER' }] }, '0.07')).toEqual(dec('0.5'));
      expect(since({ eventRow: q('0.5'), eventChanges: [{ at: FUTURE, pair: { feeType: 'flat', multiplier: '1' }, of: 'OTHER' }] }, '0.07')).toEqual(dec('0.5'));
      expect(since({ eventRow: q('0.5'), eventChanges: [{ at: START + 1, pair: q('0.99'), of: 'OTHER' }] }, '0.07')).toEqual(dec('0.5'));
      expect(since({ eventRow: q('0.5'), eventChanges: [{ at: 930, pair: NONE, of: 'OTHER' }], seriesRow: { feeType: 'flat', multiplier: '1' } })).toEqual(dec('0.5'));
    });

    it('does not count another event\'s change as the one at the start', () => {
      expect(
        since({
          eventChanges: [
            { at: 930, pair: q('0.9'), of: 'OTHER' },
            { at: START + 1, pair: q('0.2') },
          ],
          eventReadAt: START + 1,
        }),
      ).toBeUndefined();
      // with its own change still to come when the row was read, the row holds and the other event's change is not counted
      expect(
        since({
          eventChanges: [
            { at: 930, pair: q('0.9'), of: 'OTHER' },
            { at: START + 1, pair: q('0.2') },
          ],
        }),
      ).toEqual(dec('0.2'));
    });

    it('does not take another event\'s change after the start, past at the read, for its own unknown start', () => {
      expect(since({ eventChanges: [{ at: START + 1, pair: q('0.9'), of: 'OTHER' }], eventReadAt: FROM })).toEqual(dec('0.05'));
    });

    it('counts its own changes next to another event\'s', () => {
      expect(
        since({
          eventChanges: [
            { at: 930, pair: q('0.99'), of: 'OTHER' },
            { at: 930, pair: q('0.4') },
          ],
        }),
      ).toEqual(dec('0.4'));
    });

    it('ignores a series change for another series, even an unpriced or larger one', () => {
      const none = { eventRow: NONE, seriesRow: q('0.1') } as const;
      expect(since({ ...none, seriesChanges: [{ at: 930, pair: q('0.99'), of: 'OTHER' }] })).toEqual(dec('0.1'));
      expect(since({ ...none, seriesChanges: [{ at: FUTURE, pair: { feeType: 'flat', multiplier: '1' }, of: 'OTHER' }] })).toEqual(dec('0.1'));
      expect(since({ ...none, seriesChanges: [{ at: START + 1, pair: q('0.99'), of: 'OTHER' }] })).toEqual(dec('0.1'));
    });

    it('does not count another series\' change as the one at the start', () => {
      expect(
        since({
          eventRow: NONE,
          seriesChanges: [
            { at: 930, pair: q('0.9'), of: 'OTHER' },
            { at: START + 1, pair: q('0.2') },
          ],
          seriesReadAt: START + 1,
        }),
      ).toBeUndefined();
      expect(
        since({
          eventRow: NONE,
          seriesChanges: [
            { at: 930, pair: q('0.9'), of: 'OTHER' },
            { at: START + 1, pair: q('0.2') },
          ],
        }),
      ).toEqual(dec('0.2'));
    });

    it('does not take another series\' change after the start, past at the read, for its own unknown start', () => {
      expect(since({ eventRow: NONE, seriesChanges: [{ at: START + 1, pair: q('0.9'), of: 'OTHER' }], seriesReadAt: FROM })).toEqual(dec('0.03'));
    });
  });

  describe('the series\' own ticker', () => {
    it('filters the series changes by the series row\'s ticker, not by the series ticker the event names', () => {
      // inputs built by hand: the event names another series than the series row is (resolveFee would refuse these, so the choice is made here)
      const naming = (base: FeeInputs, seriesTicker: string): FeeInputs => {
        if (base.event === null) throw new Error('the test inputs have an event');
        return { ...base, event: { ...base.event, value: { ...base.event.value, seriesTicker } } };
      };
      const inputs = naming(inputsOf({ eventRow: NONE, seriesRow: q('0.1'), seriesChanges: [{ at: 930, pair: q('0.8') }] }), 'OTHERSER');
      expect(largestMultiplierSince(inputs, feeOf('0'), FROM)).toEqual(dec('0.8'));
      // a change listed for the series the event names is not counted
      const inputs2 = naming(inputsOf({ eventRow: NONE, seriesRow: q('0.1'), seriesChanges: [{ at: 930, pair: q('0.8'), of: 'OTHERSER' }] }), 'OTHERSER');
      expect(largestMultiplierSince(inputs2, feeOf('0'), FROM)).toEqual(dec('0.1'));
    });
  });

  describe('the row\'s read time: a change after the start is still to come only when it is later than the read', () => {
    const R = 950; // after the start (940), before FROM (1000)

    describe('on the event level', () => {
      it('is undefined for a change after the start at the read exactly, with none at or before the start', () => {
        expect(since({ eventChanges: [{ at: R, pair: q('0.9') }], eventReadAt: R })).toBeUndefined();
        expect(since({ eventChanges: [{ at: R, pair: q('0.01') }], eventReadAt: R })).toBeUndefined();
      });

      it('holds the row for a change one second after the read', () => {
        expect(since({ eventChanges: [{ at: R + 1, pair: q('0.9') }], eventReadAt: R })).toEqual(dec('0.9'));
        expect(since({ eventChanges: [{ at: R + 1, pair: q('0.01') }], eventReadAt: R })).toEqual(dec('0.05'));
      });

      it('is undefined for a change one second before the read', () => {
        expect(since({ eventChanges: [{ at: R - 1, pair: q('0.9') }], eventReadAt: R })).toBeUndefined();
      });

      it('is undefined when one of several later changes is at or before the read, wherever it is listed', () => {
        const early = { at: R - 5, pair: q('0.2') };
        const atRead = { at: R, pair: q('0.2') };
        const later = { at: R + 1, pair: q('0.3') };
        const future = { at: FUTURE, pair: q('0.4') };
        for (const changes of [
          [early, later, future],
          [later, future, early],
          [later, early, future],
          [future, later, atRead],
          [atRead, later, future],
          [later, atRead, future],
        ]) {
          expect(since({ eventChanges: changes, eventReadAt: R })).toBeUndefined();
        }
      });

      it('holds the row, and counts every change, when all the later changes are after the read', () => {
        const later = { at: R + 1, pair: q('0.3') };
        const future = { at: FUTURE, pair: q('0.6') };
        const mid = { at: R + 500, pair: q('0.2') };
        expect(since({ eventChanges: [later, future, mid], eventReadAt: R })).toEqual(dec('0.6'));
        expect(since({ eventChanges: [future, mid, later], eventReadAt: R })).toEqual(dec('0.6'));
        expect(since({ eventRow: q('0.7'), eventChanges: [later, future, mid], eventReadAt: R })).toEqual(dec('0.7'));
        expect(since({ eventChanges: [later, mid], eventReadAt: R })).toEqual(dec('0.3'));
      });

      it('does not apply with a change at or before the start: the later ones past at the read give no undefined', () => {
        const later = [
          { at: START + 1, pair: q('0.2') },
          { at: R, pair: q('0.3') },
          { at: R + 20, pair: q('0.4') },
        ];
        for (const before of [{ at: START, pair: q('0.1') }, { at: START - 1, pair: q('0.1') }, { at: 100, pair: q('0.1') }]) {
          expect(since({ eventChanges: [before, ...later], eventReadAt: FUTURE })).toEqual(dec('0.4'));
          expect(since({ eventChanges: [...later, before], eventReadAt: R })).toEqual(dec('0.4'));
          expect(since({ eventChanges: [before, ...later], eventReadAt: 0 })).toEqual(dec('0.4'));
        }
      });

      it('does not apply without changes after the start, whatever the read time', () => {
        for (const eventReadAt of [0, START, R, FROM, FUTURE]) {
          expect(since({ eventReadAt })).toEqual(dec('0.05'));
          expect(since({ eventChanges: [{ at: 930, pair: q('0.3') }], eventReadAt })).toEqual(dec('0.3'));
        }
      });
    });

    describe('on the series level', () => {
      const none = { eventRow: NONE, seriesRow: q('0.1') } as const;

      it('is undefined for a change after the start at the read exactly, with none at or before the start', () => {
        expect(since({ ...none, seriesChanges: [{ at: R, pair: q('0.9') }], seriesReadAt: R })).toBeUndefined();
        expect(since({ ...none, seriesChanges: [{ at: R, pair: q('0.01') }], seriesReadAt: R })).toBeUndefined();
      });

      it('holds the row for a change one second after the read', () => {
        expect(since({ ...none, seriesChanges: [{ at: R + 1, pair: q('0.9') }], seriesReadAt: R })).toEqual(dec('0.9'));
        expect(since({ ...none, seriesChanges: [{ at: R + 1, pair: q('0.01') }], seriesReadAt: R })).toEqual(dec('0.1'));
      });

      it('is undefined for a change one second before the read', () => {
        expect(since({ ...none, seriesChanges: [{ at: R - 1, pair: q('0.9') }], seriesReadAt: R })).toBeUndefined();
      });

      it('is undefined when one of several later changes is at or before the read, wherever it is listed', () => {
        const early = { at: R - 5, pair: q('0.2') };
        const atRead = { at: R, pair: q('0.2') };
        const later = { at: R + 1, pair: q('0.3') };
        const future = { at: FUTURE, pair: q('0.4') };
        for (const changes of [
          [early, later, future],
          [later, future, early],
          [future, later, atRead],
          [atRead, later, future],
          [later, atRead, future],
        ]) {
          expect(since({ ...none, seriesChanges: changes, seriesReadAt: R })).toBeUndefined();
        }
      });

      it('holds the row, and counts every change, when all the later changes are after the read', () => {
        const later = { at: R + 1, pair: q('0.3') };
        const future = { at: FUTURE, pair: q('0.6') };
        expect(since({ ...none, seriesChanges: [later, future], seriesReadAt: R })).toEqual(dec('0.6'));
        expect(since({ ...none, seriesChanges: [future, later], seriesReadAt: R })).toEqual(dec('0.6'));
        expect(since({ eventRow: NONE, seriesRow: q('0.7'), seriesChanges: [later, future], seriesReadAt: R })).toEqual(dec('0.7'));
      });

      it('does not apply with a change at or before the start: the later ones past at the read give no undefined', () => {
        const later = [
          { at: START + 1, pair: q('0.2') },
          { at: R, pair: q('0.3') },
          { at: R + 20, pair: q('0.4') },
        ];
        for (const before of [{ at: START, pair: q('0.1') }, { at: START - 1, pair: q('0.1') }, { at: 100, pair: q('0.1') }]) {
          expect(since({ ...none, seriesChanges: [before, ...later], seriesReadAt: FUTURE })).toEqual(dec('0.4'));
          expect(since({ ...none, seriesChanges: [...later, before], seriesReadAt: R })).toEqual(dec('0.4'));
          expect(since({ ...none, seriesChanges: [before, ...later], seriesReadAt: 0 })).toEqual(dec('0.4'));
        }
      });

      it('does not apply without changes after the start, whatever the read time', () => {
        for (const seriesReadAt of [0, START, R, FROM, FUTURE]) {
          expect(since({ ...none, seriesReadAt })).toEqual(dec('0.1'));
          expect(since({ ...none, seriesChanges: [{ at: 930, pair: q('0.3') }], seriesReadAt })).toEqual(dec('0.3'));
        }
      });
    });

    describe('each level with its own read time', () => {
      const eventChange = { at: R, pair: q('0.2') };

      it('uses the event\'s read time for the event\'s changes, not the series\'', () => {
        // event row read at R (the change is past), series row read long before: the event level is unknown
        expect(since({ eventRow: q('0.5'), eventChanges: [eventChange], eventReadAt: R, seriesReadAt: 0 })).toBeUndefined();
        // event row read before the change: priced, whatever the series' read time
        expect(since({ eventRow: q('0.5'), eventChanges: [eventChange], eventReadAt: R - 1, seriesReadAt: FUTURE })).toEqual(dec('0.5'));
      });

      it('uses the series\' read time for the series\' changes, not the event\'s', () => {
        const eventNone: Spec = { eventRow: NONE, seriesRow: q('0.1'), seriesChanges: [{ at: R, pair: q('0.2') }] };
        expect(since({ ...eventNone, eventReadAt: 0, seriesReadAt: R })).toBeUndefined();
        expect(since({ ...eventNone, eventReadAt: FUTURE, seriesReadAt: R - 1 })).toEqual(dec('0.2'));
        expect(since({ ...eventNone, eventReadAt: R, seriesReadAt: R - 1 })).toEqual(dec('0.2'));
      });

      it('does not look at the series\' read time while the event override is in force throughout', () => {
        expect(
          since({ eventRow: q('0.5'), seriesRow: q('0.1'), seriesChanges: [{ at: R, pair: q('0.9') }], seriesReadAt: R }),
        ).toEqual(dec('0.5'));
      });

      it('is undefined when either level has an unknown start, and defined when neither has', () => {
        const both: Spec = {
          eventRow: q('0.5'),
          eventChanges: [{ at: R, pair: NONE }],
          seriesRow: q('0.1'),
          seriesChanges: [{ at: R, pair: q('0.2') }],
        };
        expect(since({ ...both, eventReadAt: R, seriesReadAt: R - 1 })).toBeUndefined();
        expect(since({ ...both, eventReadAt: R - 1, seriesReadAt: R })).toBeUndefined();
        expect(since({ ...both, eventReadAt: R, seriesReadAt: R })).toBeUndefined();
        expect(since({ ...both, eventReadAt: R - 1, seriesReadAt: R - 1 })).toEqual(dec('0.5'));
      });
    });
  });

  describe('inputs that are not there', () => {
    const fee = feeOf('0.07');
    const base = inputsOf({ eventRow: q('0.5') });

    it('is undefined without the event', () => {
      expect(largestMultiplierSince({ ...base, event: null }, fee, FROM)).toBeUndefined();
    });

    it('is undefined without the series, even when the event override would do', () => {
      expect(largestMultiplierSince({ ...base, series: null }, fee, FROM)).toBeUndefined();
    });

    it('is undefined without the event changes', () => {
      expect(largestMultiplierSince({ ...base, eventFeeChanges: null }, fee, FROM)).toBeUndefined();
    });

    it('is undefined without the series changes, even when the event override would do', () => {
      expect(largestMultiplierSince({ ...base, seriesFeeChanges: null }, fee, FROM)).toBeUndefined();
    });

    it('is defined with all four', () => {
      expect(largestMultiplierSince(base, fee, FROM)).toEqual(dec('0.5'));
    });
  });

  describe('scales are compared exactly', () => {
    it('on the event row', () => {
      expect(since({ eventRow: q('0.0700001') }, '0.07')).toEqual({ units: 700_001n, scale: 7 });
      expect(since({ eventRow: q('0.07') }, '0.0700001')).toEqual({ units: 700_001n, scale: 7 });
      expect(since({ eventRow: q('0.07000011') }, '0.0700001')).toEqual({ units: 7_000_011n, scale: 8 });
      expect(since({ eventRow: q('0.07000001') }, '0.0700001')).toEqual({ units: 700_001n, scale: 7 });
      expect(since({ eventRow: q('0.06999') }, '0.07')).toEqual({ units: 7n, scale: 2 });
      expect(since({ eventRow: q('0.49') }, '0.5')).toEqual({ units: 5n, scale: 1 });
      expect(since({ eventRow: q('0.99999') }, '1')).toEqual({ units: 1n, scale: 0 });
      expect(since({ eventRow: q('10') }, '2')).toEqual({ units: 10n, scale: 0 });
    });

    it('on a change', () => {
      const before = { at: 900, pair: q('0.01') };
      expect(since({ eventChanges: [before, { at: START + 1, pair: q('0.0700001') }] }, '0.07')).toEqual({ units: 700_001n, scale: 7 });
      expect(since({ eventChanges: [before, { at: START + 1, pair: q('0.07') }] }, '0.0700001')).toEqual({ units: 700_001n, scale: 7 });
      expect(since({ eventChanges: [{ at: 900, pair: q('0.07') }, { at: START + 1, pair: q('0.0700001') }] }, '0')).toEqual({ units: 700_001n, scale: 7 });
      expect(since({ eventChanges: [{ at: 900, pair: q('0.0700001') }, { at: START + 1, pair: q('0.07') }] }, '0')).toEqual({ units: 700_001n, scale: 7 });
    });

    it('on the series', () => {
      expect(since({ eventRow: NONE, seriesRow: q('0.0700001') }, '0.07')).toEqual({ units: 700_001n, scale: 7 });
      expect(since({ eventRow: NONE, seriesRow: q('0.07') }, '0.0700001')).toEqual({ units: 700_001n, scale: 7 });
      expect(since({ eventRow: NONE, seriesRow: q('0.0699999') }, '0.07')).toEqual({ units: 7n, scale: 2 });
      expect(since({ eventRow: NONE, seriesRow: q('0.01'), seriesChanges: [{ at: 900, pair: q('0.0700001') }] }, '0.07')).toEqual({ units: 700_001n, scale: 7 });
    });

    it('between the event and the series, once the event override may be absent', () => {
      const e = { eventRow: q('0.07'), eventChanges: [{ at: 900, pair: q('0.07') }, { at: FUTURE, pair: NONE }] };
      expect(since({ ...e, seriesRow: q('0.0700001') })).toEqual({ units: 700_001n, scale: 7 });
      expect(since({ ...e, seriesRow: q('0.0699999') })).toEqual({ units: 7n, scale: 2 });
    });
  });
});

// ---- maxOrderFee ------------------------------------------------------------------------------------------------------

describe('maxOrderFee', () => {
  it('is feeBound at the worst price and the multiplier, on the cent grid', () => {
    for (const side of ['bid', 'ask'] as const) {
      for (const price of [1, 2500, 4999, 5000, 5001, 7500, 9999]) {
        for (const count of [1, 100, 250]) {
          expect(maxOrderFee(dec('0.2'), side, price, count)).toBe(feeBound([{ price: worstFeePrice(side, price), qty: count }], dec('0.2'), CENT_GRID));
        }
      }
    }
  });

  it('matches hand-worked values: multiplier 0.07, one contract at 50 cents', () => {
    // exact fee 7 x 7 x 100 x 5000 x 5000 / 10^8 = 1225; plus 100 for the fills, plus 10000 for the grid
    expect(maxOrderFee(dec('0.07'), 'bid', 5000, ONE_CONTRACT)).toBe(11_325);
    expect(maxOrderFee(dec('0.07'), 'ask', 5000, ONE_CONTRACT)).toBe(11_325);
  });

  it('matches hand-worked values: multiplier 1, one contract at 50 cents', () => {
    // 0.07 x 0.25 = $0.0175 = 17500; plus 100, plus 10000
    expect(maxOrderFee(dec('1'), 'bid', 5000, ONE_CONTRACT)).toBe(27_600);
  });

  it('rounds the exact fee up: 0.07, 0.01 contracts at 50 cents', () => {
    // 12.25 rounds up to 13; plus 1, plus 10000
    expect(maxOrderFee(dec('0.07'), 'bid', 5000, 1)).toBe(10_014);
  });

  it('rounds up a tiny exact fee to a whole unit: 0.07, 0.01 contracts at 1 cent of a cent', () => {
    // 49 x 1 x 1 x 9999 / 10^8 is under 1, rounded up to 1; plus 1, plus 10000
    expect(maxOrderFee(dec('0.07'), 'bid', 1, 1)).toBe(10_002);
  });

  it('takes the fee at the limit below 50 cents', () => {
    // 100 x 2000 x 8000 x 7 / 10^6 = 11200 exactly; plus 100, plus 10000
    expect(maxOrderFee(dec('1'), 'bid', 2000, ONE_CONTRACT)).toBe(21_300);
    // an ask at yes 8000 pays 2000: the same
    expect(maxOrderFee(dec('1'), 'ask', 8000, ONE_CONTRACT)).toBe(21_300);
    expect(maxOrderFee(dec('1'), 'bid', 3000, 250)).toBe(47_000);
  });

  it('prices a limit above 50 cents at 50 cents', () => {
    expect(maxOrderFee(dec('1'), 'bid', 9000, ONE_CONTRACT)).toBe(27_600);
    expect(maxOrderFee(dec('1'), 'bid', 5001, ONE_CONTRACT)).toBe(27_600);
    expect(maxOrderFee(dec('1'), 'ask', 1000, ONE_CONTRACT)).toBe(27_600);
    expect(maxOrderFee(dec('1'), 'ask', 4999, ONE_CONTRACT)).toBe(27_600);
  });

  it('takes a multiplier of 0.5', () => {
    // 5 x 7 x 2.5e9 / 10^7 = 8750; plus 100, plus 10000
    expect(maxOrderFee(dec('0.5'), 'bid', 5000, ONE_CONTRACT)).toBe(18_850);
  });

  it('takes the multiplier at any scale', () => {
    expect(maxOrderFee(dec('0.500'), 'bid', 5000, ONE_CONTRACT)).toBe(18_850);
    expect(maxOrderFee(dec('1.0'), 'bid', 5000, ONE_CONTRACT)).toBe(27_600);
  });

  it('is 0 for a multiplier of 0: no fee, no fills, no grid step', () => {
    expect(maxOrderFee(dec('0'), 'bid', 5000, ONE_CONTRACT)).toBe(0);
    expect(maxOrderFee(dec('0.0'), 'ask', 2000, 7)).toBe(0);
  });

  it('refuses bad input with a RangeError', () => {
    const m = dec('0.07');
    for (const price of [0, 10_000, -1, 0.5, Number.NaN]) expect(() => maxOrderFee(m, 'bid', price, 100)).toThrow(RangeError);
    for (const count of [0, -1, 0.5, Number.NaN]) expect(() => maxOrderFee(m, 'ask', 5000, count)).toThrow(RangeError);
  });

  it('refuses bad input with a RangeError even where the fee could not be worked out', () => {
    const huge = dec('100000000000000000000');
    expect(() => maxOrderFee(huge, 'bid', 0, 100)).toThrow(RangeError);
    expect(() => maxOrderFee(huge, 'ask', 5000, 0)).toThrow(RangeError);
    expect(() => maxOrderFee(dec('-1'), 'ask', 5000, 0)).toThrow(RangeError);
  });

  it('is undefined for a bound beyond a safe integer', () => {
    // 7 x 25e6 x 1e15 / 10^6 = 1.75e17 is beyond 2^53
    expect(maxOrderFee(dec('1'), 'bid', 5000, 1e15)).toBeUndefined();
    expect(maxOrderFee(dec('100000000000000000000'), 'bid', 5000, ONE_CONTRACT)).toBeUndefined();
  });

  it('is undefined for a multiplier feeBound refuses (a negative one)', () => {
    expect(maxOrderFee(dec('-0.07'), 'bid', 5000, ONE_CONTRACT)).toBeUndefined();
  });
});
