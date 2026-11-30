import { describe, expect, it } from 'vitest';
import { eventClose, eventOpen, horizonsFor, parseHorizonOverride, plannedHorizons } from './horizons';

describe('horizonsFor', () => {
  const LONGEST = [2_419_200, 604_800, 86_400, 3600, 300, 30];

  it.each([
    ['fifteen_min', [1800, 900, 60, 30]],
    ['hourly', [1800, 900, 60, 30]],
    ['daily', [86_400, 3600, 300, 30]],
    ['weekly', [604_800, 86_400, 3600, 300, 30]],
    ['monthly', LONGEST],
    ['quarterly', LONGEST],
    ['annual', LONGEST],
  ])('%s takes its row', (frequency, expected) => {
    expect(horizonsFor(frequency)).toEqual(expected);
  });

  it.each([['one_off'], ['custom'], ['a_word_kalshi_adds_later'], [''], ['constructor'], ['toString']])('%j takes the longest set', (frequency) => {
    expect(horizonsFor(frequency)).toEqual(LONGEST);
  });

  it('takes the longest set when there is no frequency', () => {
    expect(horizonsFor(null)).toEqual(LONGEST);
  });

  it('reads a word without regard to case or surrounding spaces', () => {
    expect(horizonsFor(' Daily ')).toEqual([86_400, 3600, 300, 30]);
  });

  it('always ends in the 30-second last quote, and lists the largest first', () => {
    for (const f of ['fifteen_min', 'hourly', 'daily', 'weekly', 'monthly', 'quarterly', 'annual', 'one_off', null]) {
      const h = horizonsFor(f);
      expect(h[h.length - 1]).toBe(30);
      expect([...h].sort((a, b) => b - a)).toEqual(h);
    }
  });

  it('gives a copy, so changing one answer never changes the next', () => {
    const first = horizonsFor('daily');
    first.length = 0;
    expect(horizonsFor('daily')).toHaveLength(4);
  });
});

describe('the event close and open', () => {
  it('takes the earliest close among the markets, so no market is past its close', () => {
    expect(eventClose([{ closeTs: 300 }, { closeTs: 100 }, { closeTs: 200 }])).toBe(100);
  });

  it('ignores a market with no close, and gives null when none has one', () => {
    expect(eventClose([{ closeTs: null }, { closeTs: 500 }])).toBe(500);
    expect(eventClose([{ closeTs: 500 }, { closeTs: null }])).toBe(500);
    expect(eventClose([{ closeTs: null }])).toBeNull();
    expect(eventClose([])).toBeNull();
  });

  it('takes the latest open, so every market is open, ignoring a market with none', () => {
    expect(eventOpen([{ openTs: 50 }, { openTs: null }, { openTs: 20 }])).toBe(50);
    expect(eventOpen([{ openTs: 20 }, { openTs: null }])).toBe(20);
    expect(eventOpen([{ openTs: 20 }, { openTs: 50 }])).toBe(50); // the first one that has an open is not the one
    expect(eventOpen([{ openTs: 50 }, { openTs: 20 }])).toBe(50);
    expect(eventOpen([{ openTs: null }])).toBeNull();
    expect(eventOpen([])).toBeNull();
  });

  it('does not read an open that is not a number as the latest', () => {
    expect(eventOpen([{ openTs: Number.NaN }, { openTs: 40 }])).toBe(40);
    expect(eventOpen([{ openTs: Number.POSITIVE_INFINITY }, { openTs: 40 }])).toBe(40);
  });

  it('does not read a time that is not a number as the earliest', () => {
    expect(eventClose([{ closeTs: Number.NaN }, { closeTs: 70 }])).toBe(70);
  });
});

describe('plannedHorizons', () => {
  const CLOSE = 1_000_000;

  it('puts each snapshot its horizon before the close, in the order given', () => {
    expect(plannedHorizons(CLOSE, null, [3600, 300, 30])).toEqual([
      { horizonSec: 3600, atTs: CLOSE - 3600 },
      { horizonSec: 300, atTs: CLOSE - 300 },
      { horizonSec: 30, atTs: CLOSE - 30 },
    ]);
  });

  it('skips a horizon that falls before the markets open, and keeps one exactly at the open', () => {
    const open = CLOSE - 300;
    expect(plannedHorizons(CLOSE, open, [3600, 300, 30]).map((p) => p.horizonSec)).toEqual([300, 30]);
    expect(plannedHorizons(CLOSE, open + 1, [3600, 300, 30]).map((p) => p.horizonSec)).toEqual([30]);
  });

  it('skips a horizon at or after the close', () => {
    expect(plannedHorizons(CLOSE, null, [60, 1, 0, -5]).map((p) => p.horizonSec)).toEqual([60, 1]);
  });

  it('plans nothing when every horizon is skipped', () => {
    expect(plannedHorizons(CLOSE, CLOSE - 10, [3600, 300, 30])).toEqual([]);
    expect(plannedHorizons(CLOSE, null, [])).toEqual([]);
  });

  it('does not plan a horizon that is not a number', () => {
    expect(plannedHorizons(CLOSE, null, [Number.NaN, 30]).map((p) => p.horizonSec)).toEqual([30]);
  });
});

describe('parseHorizonOverride', () => {
  it('reads comma-separated whole seconds, largest first, spaces allowed', () => {
    expect(parseHorizonOverride('20,10,5')).toEqual([20, 10, 5]);
    expect(parseHorizonOverride(' 5 , 20,10 ')).toEqual([20, 10, 5]);
    expect(parseHorizonOverride('7')).toEqual([7]);
  });

  it('drops a repeated horizon, so two entries never ask for the same snapshot', () => {
    expect(parseHorizonOverride('10,10,5')).toEqual([10, 5]);
  });

  it('accepts ten horizons and refuses eleven', () => {
    const ten = Array.from({ length: 10 }, (_, i) => i + 1);
    expect(parseHorizonOverride(ten.join(','))).toEqual([...ten].reverse());
    expect(parseHorizonOverride([...ten, 11].join(','))).toBeNull();
  });

  it.each([[undefined], [''], [' '], [','], ['10,'], [',10'], ['10,,5'], ['0'], ['-5'], ['+5'], ['1.5'], ['1e3'], ['010'], ['abc'], ['10,abc'], ['10;5'], ['9007199254740993']])(
    '%j gives null',
    (text) => {
      expect(parseHorizonOverride(text)).toBeNull();
    },
  );
});
