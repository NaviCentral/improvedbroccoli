import { describe, expect, it } from 'vitest';
import { parseExactDecimal } from '../kalshi/decimal';
import { strikeBounds, type StrikeFields } from './bounds';

// Invented values only. The one bounds function the coverage proof and the threshold ladder share.

const dec = (t: string) => parseExactDecimal(t)!;
const fields = (strikeType: string | null, floorStrike: string | null, capStrike: string | null, unreadable: string[] = []): StrikeFields => ({
  strikeType,
  floorStrike,
  capStrike,
  unreadable,
});

describe('strikeBounds', () => {
  it('reads each strike type\'s YES range with its inclusive and exclusive ends, and the text each end came from', () => {
    expect(strikeBounds(fields('between', '71', '72'))).toEqual({
      lower: { value: dec('71'), text: '71', inclusive: true },
      upper: { value: dec('72'), text: '72', inclusive: true },
    });
    expect(strikeBounds(fields('greater', '71', null))).toMatchObject({ lower: { inclusive: false, text: '71' }, upper: null });
    expect(strikeBounds(fields('greater_or_equal', '71', null))).toMatchObject({ lower: { inclusive: true }, upper: null });
    expect(strikeBounds(fields('less', null, '71'))).toMatchObject({ lower: null, upper: { inclusive: false } });
    expect(strikeBounds(fields('less_or_equal', null, '71'))).toMatchObject({ lower: null, upper: { inclusive: true } });
    expect(strikeBounds(fields('between', '72', '72'))).not.toBeNull(); // floor = cap is allowed
  });

  it('gives no numeric bounds when the row in the table does not hold, a bound cannot be read, or a live mark names a bound field', () => {
    const none: StrikeFields[] = [
      fields('greater', null, null), // no floor
      fields('greater', '71', '80'), // a cap too
      fields('greater_or_equal', '71', '{"x":1}'), // a cap too, unreadable
      fields('less', '60', '71'), // a floor too
      fields('less', 'abc', '100'), // a floor too, even an unreadable one
      fields('less_or_equal', null, null),
      fields('between', '73', '72'), // floor > cap
      fields('between', '71', null),
      fields('between', '"71"', '72'), // a floor kept as text
      fields('greater', '{"x":1}', null),
      fields('greater', '1e3', null), // not a plain decimal
      fields('custom', null, null),
      fields('structured', '71', null),
      fields('functional', '71', null),
      fields(null, '71', null),
      fields('greater', '71', null, ['floor_strike']), // a live mark
      fields('less', null, '71', ['cap_strike']),
      fields('less', null, '71', ['strike_type']),
      fields('between', '71', '72', ['additional_metadata']), // the strikes can ride in the metadata
    ];
    for (const m of none) expect(strikeBounds(m), JSON.stringify(m)).toBeNull();
    // A mark on a field that isn't a bound leaves the bounds alone (the $1 test is what it fails).
    expect(strikeBounds(fields('less', null, '71', ['custom_strike']))).not.toBeNull();
  });
});
