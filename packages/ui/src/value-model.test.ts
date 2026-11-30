import type { BasisValues, EventAccount, KellyView, SideValues } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import {
  bankrollPart,
  betterSide,
  clockText,
  dollarsText,
  evCentsText,
  evPercentText,
  exactDollarsText,
  hasNoEdge,
  isValueColumn,
  kellyCell,
  NONE,
  positionsPart,
  reasonPhrase,
  refreshButton,
  signedDollarsText,
  valueCells,
  valueDetail,
  valueSortValue,
} from './value-model';

/** Expected value of buying one side, the core's pricing way (packages/core/src/pricing): dollars per contract, with its share of the cost. */
const side = (perContract: number, over: Partial<SideValues> = {}): SideValues => ({
  probability: 0.45,
  ev: { kind: 'value', value: { price: 4000, quantity: 100, cost: 426_900, perContract, percent: (perContract / 0.4269) * 100 } },
  kelly: { kind: 'value', value: kelly() },
  ...over,
});

/** A Kelly size from the spec's first example: 48.31 contracts costing $20.15 on a $2,000 bankroll. */
function kelly(over: Partial<KellyView> = {}): KellyView {
  return { quantity: 4831, cost: 20_150_439, stake: 20_153_550, bankroll: 2_000_000_000, fullKelly: 0.040307, usedFraction: 0.010077, cappedByBook: false, ...over };
}

const withheld = (reason: string): SideValues => ({ probability: null, ev: { kind: 'withheld', reason }, kelly: { kind: 'withheld', reason } });
const basis = (yes: SideValues, no: SideValues): BasisValues => ({ yes, no });

describe('the better side', () => {
  it('is the side with the higher expected value per contract', () => {
    expect(betterSide(basis(side(0.0231), side(-0.0966)))).toBe('yes');
    expect(betterSide(basis(side(-0.0966), side(0.0231)))).toBe('no');
    expect(betterSide(basis(side(-0.3), side(-0.1)))).toBe('no'); // both negative: the less bad one
  });

  it('is YES on a tie', () => {
    expect(betterSide(basis(side(0.01), side(0.01)))).toBe('yes');
  });

  it('is the side that has an expected value when the other has none', () => {
    expect(betterSide(basis(withheld('not-enough-size'), side(-0.5)))).toBe('no');
    expect(betterSide(basis(side(-0.5), withheld('not-enough-size')))).toBe('yes');
  });

  it('falls back to the side with a Kelly size when neither has an expected value (a book thinner than the reference size)', () => {
    const thin = (fullKelly: number): SideValues => ({ probability: 0.5, ev: { kind: 'withheld', reason: 'not-enough-size' }, kelly: { kind: 'value', value: kelly({ fullKelly }) } });
    expect(betterSide(basis(thin(0.02), thin(0.05)))).toBe('no');
    expect(betterSide(basis(thin(0.05), withheld('not-enough-size')))).toBe('yes');
  });

  /** A side with no expected value (a book thinner than the reference size) but a Kelly size. */
  const kellyOnly = (fullKelly: number): SideValues => ({ probability: 0.5, ev: { kind: 'withheld', reason: 'not-enough-size' }, kelly: { kind: 'value', value: kelly({ fullKelly }) } });

  it('shows a side with only a Kelly size over a side whose expected value is not above zero', () => {
    expect(betterSide(basis(side(-0.3), kellyOnly(0.02)))).toBe('no');
    expect(betterSide(basis(kellyOnly(0.02), side(-0.3)))).toBe('yes');
    expect(betterSide(basis(side(0), kellyOnly(0.02)))).toBe('no'); // zero is not an edge either
    expect(betterSide(basis(side(-0.3, { kelly: { kind: 'withheld', reason: 'no-edge' } }), kellyOnly(0.02)))).toBe('no');
  });

  it('is YES on a tie between two sides with only a Kelly size and the same full Kelly', () => {
    expect(betterSide(basis(kellyOnly(0.03), kellyOnly(0.03)))).toBe('yes');
  });

  it('still shows a side with only a Kelly size of 0 contracts over a side with a negative expected value', () => {
    const tiny: SideValues = { probability: 0.5, ev: { kind: 'withheld', reason: 'not-enough-size' }, kelly: { kind: 'value', value: kelly({ quantity: 0, cost: 0, fullKelly: 0.001 }) } };
    expect(betterSide(basis(side(-0.3), tiny))).toBe('no');
    expect(betterSide(basis(tiny, side(-0.3)))).toBe('yes');
    const c = valueCells(basis(side(-0.3), tiny), 'fair');
    expect(c.text.valueKelly).toBe('too small');
    expect(c.muted).toBe(false);
  });

  it('shows the side with a positive expected value over a side with only a Kelly size', () => {
    expect(betterSide(basis(side(0.01), kellyOnly(0.2)))).toBe('yes');
    expect(betterSide(basis(kellyOnly(0.2), side(0.01)))).toBe('no');
  });

  it('keeps the less negative expected value when neither side has a Kelly size only', () => {
    expect(betterSide(basis(side(-0.3), side(-0.1)))).toBe('no');
    expect(betterSide(basis(side(-0.3), withheld('not-enough-size')))).toBe('yes');
    expect(betterSide(basis(withheld('not-enough-size'), side(-0.3)))).toBe('no');
  });

  it('is nothing when neither side has a figure', () => {
    expect(betterSide(basis(withheld('no-probability'), withheld('no-probability')))).toBeNull();
  });

  it('has no edge only when its expected value is not above zero', () => {
    expect(hasNoEdge(side(-0.01))).toBe(true);
    expect(hasNoEdge(side(0))).toBe(true);
    expect(hasNoEdge(side(0.0001))).toBe(false);
    expect(hasNoEdge(withheld('not-enough-size'))).toBe(false);
  });
});

describe('the figures', () => {
  it('shows expected value in cents and as a percentage, signed, with the minus sign', () => {
    expect(evCentsText(0.0231)).toBe('+2.31¢');
    expect(evCentsText(-0.0966)).toBe('−9.66¢');
    expect(evPercentText(5.41)).toBe('+5.41%'); // percentage points, as the core sends them
    expect(evPercentText(-14.94)).toBe('−14.94%');
    expect(evCentsText(0)).toBe('0.00¢');
  });

  it('shows dollars to the cent without cents for a whole number, and exactly when exact', () => {
    expect(dollarsText(2_000_000_000)).toBe('$2,000');
    expect(dollarsText(20_150_439)).toBe('$20.15');
    expect(dollarsText(10_000)).toBe('$0.01');
    expect(exactDollarsText(426_900)).toBe('$0.4269');
    expect(exactDollarsText(646_592)).toBe('$0.646592');
    expect(exactDollarsText(41_700_000)).toBe('$41.70');
    expect(signedDollarsText(0.0231)).toBe('+$0.0231');
    expect(signedDollarsText(-0.0966)).toBe('−$0.0966');
  });

  it('shows the time of day as hours and minutes in two digits', () => {
    expect(clockText(new Date(2026, 10, 12, 14, 2).getTime() / 1000)).toBe('14:02');
    expect(clockText(new Date(2026, 10, 12, 9, 5).getTime() / 1000)).toBe('09:05');
  });
});

describe('the cells of a row', () => {
  it("show the better side, its expected value and percentage, and Kelly's size in contracts and dollars", () => {
    const c = valueCells(basis(side(0.0231), side(-0.0966)), 'fair');
    expect(c.text).toEqual({ valueSide: 'Buy YES', valueEv: '+2.31¢', valueEvPct: '+5.41%', valueKelly: '48.31 · $20.15' });
    expect(c.side).toBe('yes');
    expect(c.muted).toBe(false);
    expect(c.title.valueKelly).toContain("before improvedbroccoli's own caps on an order (1 contract an order, 3 open orders, 3 contracts a market or event while the caps hold)");
    expect(c.title.valueEv).toContain('$0.4269'); // the cost, money units
    expect(c.title.valueEv).toContain('40%'); // the average price, price units
  });

  it('show NO when it is better', () => {
    expect(valueCells(basis(side(-0.0966), side(0.0231)), 'mine').text.valueSide).toBe('Buy NO');
  });

  it('say "No edge on either side" only when the other side is known and has no edge either', () => {
    const NOTE = 'No edge on either side';
    expect(valueCells(basis(side(-0.05), side(-0.0966)), 'fair').title.valueSide).toContain(NOTE);
    expect(valueCells(basis(side(-0.0966), side(0)), 'fair').title.valueSide).toContain(NOTE);
    const unknown = valueCells(basis(side(-0.05), withheld('not-enough-size')), 'fair');
    expect(unknown.muted).toBe(true);
    expect(unknown.title.valueSide).not.toContain(NOTE);
    expect(unknown.title.valueSide).toContain(reasonPhrase('not-enough-size')); // the versus sentence says why
    expect(valueCells(basis(side(0.02), side(-0.1)), 'fair').title.valueSide).not.toContain(NOTE);
  });

  it('grey the cells and say "no edge" in place of Kelly when the better side is still negative', () => {
    const c = valueCells(basis(side(-0.05), side(-0.0966)), 'fair');
    expect(c.text.valueSide).toBe('Buy YES');
    expect(c.text.valueEv).toBe('−5.00¢');
    expect(c.text.valueKelly).toBe('no edge');
    expect(c.muted).toBe(true);
  });

  it('show the dash and say why, in words, when nothing can be shown', () => {
    const c = valueCells(basis(withheld('no-probability'), withheld('no-probability')), 'mine');
    expect(Object.values(c.text)).toEqual([NONE, NONE, NONE, NONE]);
    expect(c.title.valueEv).toContain(reasonPhrase('no-probability'));
    expect(c.side).toBeNull();
    expect(c.muted).toBe(false);
  });

  it("name each side's own reason when the two differ", () => {
    const c = valueCells(basis(withheld('not-proven'), withheld('price-unusable')), 'fair');
    expect(c.title.valueSide).toContain(reasonPhrase('not-proven'));
    expect(c.title.valueSide).toContain(reasonPhrase('price-unusable'));
  });

  it('say why the expected value is missing when only Kelly can be shown', () => {
    const thin: SideValues = { probability: 0.5, ev: { kind: 'withheld', reason: 'not-enough-size' }, kelly: { kind: 'value', value: kelly() } };
    const c = valueCells(basis(thin, withheld('not-enough-size')), 'fair');
    expect(c.text.valueEv).toBe(NONE);
    expect(c.title.valueEv).toContain(reasonPhrase('not-enough-size'));
    expect(c.text.valueKelly).toBe('48.31 · $20.15');
  });

  it('show a Kelly-only side with its size, a dash for the expected value and why on hover, over a side with no edge', () => {
    const thin: SideValues = { probability: 0.5, ev: { kind: 'withheld', reason: 'not-enough-size' }, kelly: { kind: 'value', value: kelly({ cappedByBook: true }) } };
    const c = valueCells(basis(side(-0.3), thin), 'fair');
    expect(c.side).toBe('no');
    expect(c.muted).toBe(false);
    expect(c.text).toEqual({ valueSide: 'Buy NO', valueEv: NONE, valueEvPct: NONE, valueKelly: '48.31 · $20.15 · book-limited' });
    expect(c.title.valueEv).toContain(reasonPhrase('not-enough-size'));
    expect(valueSortValue('valueKelly', basis(side(-0.3), thin))).toBe(20_150_439);
    expect(valueSortValue('valueEv', basis(side(-0.3), thin))).toBeUndefined();
    expect(valueSortValue('valueSide', basis(side(-0.3), thin))).toBe('Buy NO');
  });

  it('say the reading of the settings, not a figure, while they are not read', () => {
    const c = valueCells(basis(withheld('settings-not-read'), withheld('settings-not-read')), 'fair');
    expect(c.side).toBeNull();
    expect(c.title.valueKelly).toContain(reasonPhrase('settings-not-read'));
  });

  it('change the key with any figure or the basis, and not otherwise', () => {
    const a = basis(side(0.0231), side(-0.0966));
    expect(valueCells(a, 'fair').key).toBe(valueCells(basis(side(0.0231), side(-0.0966)), 'fair').key);
    expect(valueCells(a, 'fair').key).not.toBe(valueCells(a, 'mine').key);
    expect(valueCells(a, 'fair').key).not.toBe(valueCells(basis(side(0.0231), side(-0.0965)), 'fair').key);
  });

  it('know which ids are value columns', () => {
    expect(isValueColumn('valueKelly')).toBe(true);
    expect(isValueColumn('mine')).toBe(false);
  });
});

describe("Kelly's words", () => {
  const cell = (over: Partial<KellyView> = {}, noEdge = false) => kellyCell({ kind: 'value', value: kelly(over) }, noEdge);
  const withheldCell = (reason: string) => kellyCell({ kind: 'withheld', reason }, false);

  it('shows contracts to 0.01 and dollars', () => {
    expect(cell().text).toBe('48.31 · $20.15');
    expect(cell({ quantity: 2000, cost: 8_348_000 }).text).toBe('20 · $8.35');
  });

  it('says "too small" for a quantity of 0, and for the core\'s own reason, and the full words in full', () => {
    expect(cell({ quantity: 0, cost: 0 }).text).toBe('too small');
    expect(cell({ quantity: 0, cost: 0 }).long).toBe('stake below the smallest order');
    expect(withheldCell('stake-below-smallest-order').text).toBe('too small');
    expect(withheldCell('stake-below-smallest-order').long).toBe('stake below the smallest order');
    expect(withheldCell('stake-below-smallest-order').title).toContain('below the smallest order');
  });

  it('says "book-limited" next to the size when the book ran out first, and "limited by the book" in full and on hover', () => {
    const c = cell({ quantity: 2000, cost: 8_348_000, cappedByBook: true });
    expect(c.text).toBe('20 · $8.35 · book-limited');
    expect(c.long).toBe('20 · $8.35 · limited by the book');
    expect(c.title).toContain('limited by the book');
  });

  it('says "no edge" for the core\'s own reason, and for a side whose expected value is not above zero', () => {
    expect(withheldCell('no-edge').text).toBe('no edge');
    expect(cell({}, true).text).toBe('no edge');
    expect(cell({}, true).long).toBe('no edge');
  });

  it('says "held" and "no key" in short, with the reason in full beside the dash for the popover and on hover', () => {
    const held = withheldCell('holds-position');
    expect(held.text).toBe('held');
    expect(held.long).toContain(reasonPhrase('holds-position'));
    expect(held.title).toContain(reasonPhrase('holds-position'));
    const noKey = withheldCell('no-read-key');
    expect(noKey.text).toBe('no key');
    expect(noKey.long).toContain(reasonPhrase('no-read-key'));
    expect(noKey.title).toContain(reasonPhrase('no-read-key'));
  });

  it('shows the dash for any other reason, and says it in words on hover and in full', () => {
    for (const reason of ['positions-not-yet-known', 'positions-failed', 'no-bankroll', 'settings-not-read']) {
      const c = withheldCell(reason);
      expect(c.text, reason).toBe(NONE);
      expect(c.long, reason).toContain(reasonPhrase(reason));
      expect(c.title, reason).toContain(reasonPhrase(reason));
    }
  });

  it('carries the label about the safety caps wherever it shows a size', () => {
    expect(cell().title).toContain("before improvedbroccoli's own caps on an order (1 contract an order, 3 open orders, 3 contracts a market or event while the caps hold)");
  });

  it('gives the share of the bankroll to two decimals on hover', () => {
    expect(cell().title).toContain('(1.01% of it is the stake)');
    expect(cell({ usedFraction: 0.0004 }).title).toContain('(0.04% of it');
  });
});

describe('the reason words', () => {
  it('have a plain phrase for every word the core sends the value cells', () => {
    const words = [
      'not-one-dollar', 'payout-unknown', 'fee-unknown', 'fee-type-not-supported', 'price-unusable', 'not-enough-size', 'no-edge', 'stake-below-smallest-order',
      'holds-position', 'positions-not-yet-known', 'no-bankroll', 'input-invalid', 'not-proven', 'out-of-date', 'event-unknown', 'series-unknown',
      'no-fresh-event-read', 'no-probability', 'owner-not-read', 'no-read-key', 'settings-not-read', 'positions-failed',
    ];
    for (const w of words) expect(reasonPhrase(w), w).not.toBe(w);
  });

  it('words owner-not-read as the file not being read, not as there being no probability', () => {
    expect(reasonPhrase('owner-not-read')).not.toBe(reasonPhrase('no-probability'));
    const c = valueCells(basis(withheld('owner-not-read'), withheld('owner-not-read')), 'mine');
    expect(c.title.valueEv).toContain(reasonPhrase('owner-not-read'));
  });

  it("says a threshold ladder's fair basis is withheld because the event is not proven", () => {
    const c = valueCells(basis(withheld('not-proven'), withheld('not-proven')), 'fair');
    expect(c.title.valueSide).toContain("isn't proven to cover every outcome");
  });
});

describe("the popover (the core's pricing table)", () => {
  const rowsOf = (d: ReturnType<typeof valueDetail>, which: 'yes' | 'no') => Object.fromEntries(d.sides.find((x) => x.side === which)!.rows.map((r) => [r.key, r.text]));

  it("lists both sides' price, size, cost with fees, probability, expected value and percentage, as the spec's examples read", () => {
    const yes: SideValues = { probability: 0.45, ev: { kind: 'value', value: { price: 4000, quantity: 100, cost: 426_900, perContract: 0.0231, percent: 5.41 } }, kelly: { kind: 'value', value: kelly() } };
    const no: SideValues = { probability: 0.55, ev: { kind: 'value', value: { price: 6200, quantity: 100, cost: 646_592, perContract: -0.0966, percent: -14.94 } }, kelly: { kind: 'withheld', reason: 'no-edge' } };
    const d = valueDetail(basis(yes, no), 'fair', 'Outcome A');
    expect(rowsOf(d, 'yes')).toMatchObject({ buy: 'YES', price: '40%', size: '1 contract', cost: '$0.4269', probability: '45%', ev: '+$0.0231', evPct: '+5.41%' });
    expect(rowsOf(d, 'no')).toMatchObject({ buy: 'NO', price: '62%', size: '1 contract', cost: '$0.646592', probability: '55%', ev: '−$0.0966', evPct: '−14.94%' });
    expect(d.heading).toBe('Outcome A: value against Fair');
    expect(d.sides.map((x) => x.better)).toEqual([true, false]);
  });

  it('gives Kelly for each side, with the full fraction, the stake and the bankroll when there is a size', () => {
    const d = valueDetail(basis(side(0.0231), side(0.01, { kelly: { kind: 'withheld', reason: 'holds-position' } })), 'mine', 'A');
    expect(rowsOf(d, 'yes')).toMatchObject({ kelly: '48.31 · $20.15', fullKelly: '4.03% / 1.01%', stake: '$20.15355', bankroll: '$2,000' });
    expect(rowsOf(d, 'no').kelly).toContain(reasonPhrase('holds-position'));
    expect(rowsOf(d, 'no').fullKelly).toBeUndefined();
    expect(d.heading).toBe('A: value against Mine');
  });

  it('says why a side has no expected value, in words', () => {
    const d = valueDetail(basis(withheld('not-enough-size'), withheld('no-probability')), 'fair', 'A');
    expect(rowsOf(d, 'yes').ev).toContain(reasonPhrase('not-enough-size'));
    expect(rowsOf(d, 'no').ev).toContain(reasonPhrase('no-probability'));
    expect(rowsOf(d, 'yes').price).toBeUndefined();
    expect(d.sides.map((x) => x.better)).toEqual([false, false]);
  });

  it('says the full words where the cell says the short ones', () => {
    const kellyRow = (k: SideValues['kelly']) => rowsOf(valueDetail(basis(side(0.02, { kelly: k }), side(-0.1)), 'fair', 'A'), 'yes').kelly;
    const cellOf = (k: SideValues['kelly']) => valueCells(basis(side(0.02, { kelly: k }), side(-0.1)), 'fair').text.valueKelly;
    const small = { kind: 'value', value: kelly({ quantity: 0, cost: 0 }) } as const;
    const book = { kind: 'value', value: kelly({ cappedByBook: true }) } as const;
    expect([cellOf(small), kellyRow(small)]).toEqual(['too small', 'stake below the smallest order']);
    expect([cellOf(book), kellyRow(book)]).toEqual(['48.31 · $20.15 · book-limited', '48.31 · $20.15 · limited by the book']);
    const held = { kind: 'withheld', reason: 'holds-position' } as const;
    expect(cellOf(held)).toBe('held');
    expect(kellyRow(held)).toContain(reasonPhrase('holds-position'));
    const noKey = { kind: 'withheld', reason: 'no-read-key' } as const;
    expect(cellOf(noKey)).toBe('no key');
    expect(kellyRow(noKey)).toContain(reasonPhrase('no-read-key'));
  });

  it('gives a small fraction two decimals, so it never reads 0% beside a stake', () => {
    const d = valueDetail(basis(side(0.02, { kelly: { kind: 'value', value: kelly({ fullKelly: 0.0016, usedFraction: 0.0004 }) } }), side(-0.1)), 'fair', 'A');
    expect(rowsOf(d, 'yes').fullKelly).toBe('0.16% / 0.04%');
  });

  it('says no edge in place of a size on a side whose expected value is not above zero', () => {
    const d = valueDetail(basis(side(-0.01), side(-0.02)), 'fair', 'A');
    expect(rowsOf(d, 'yes').kelly).toBe('no edge');
    expect(rowsOf(d, 'yes').stake).toBeUndefined();
  });
});

describe('the sort values', () => {
  it("are the shown side's figures, and nothing when the row shows nothing for them", () => {
    const v = basis(side(-0.1, { kelly: { kind: 'withheld', reason: 'no-edge' } }), side(0.05));
    expect(valueSortValue('valueSide', v)).toBe('Buy NO');
    expect(valueSortValue('valueEv', v)).toBe(0.05);
    expect(valueSortValue('valueEvPct', v)).toBeCloseTo((0.05 / 0.4269) * 100);
    expect(valueSortValue('valueKelly', v)).toBe(20_150_439);
    const none = basis(withheld('no-probability'), withheld('no-probability'));
    for (const id of ['valueSide', 'valueEv', 'valueEvPct', 'valueKelly'] as const) expect(valueSortValue(id, none)).toBeUndefined();
  });

  it('sort a Kelly size of 0 contracts ("too small") as nothing, and any size above 0 as its cost', () => {
    const tooSmall = side(0.02, { kelly: { kind: 'value', value: kelly({ quantity: 0, cost: 0 }) } });
    expect(valueCells(basis(tooSmall, side(-0.1)), 'fair').text.valueKelly).toBe('too small');
    expect(valueSortValue('valueKelly', basis(tooSmall, side(-0.1)))).toBeUndefined();
    expect(valueSortValue('valueKelly', basis(side(0.02, { kelly: { kind: 'value', value: kelly({ quantity: 1, cost: 4000 }) } }), side(-0.1)))).toBe(4000);
  });

  it('give a side with no edge no Kelly size to sort by', () => {
    expect(valueSortValue('valueKelly', basis(side(-0.1), side(-0.2)))).toBeUndefined();
  });
});

describe('the account line', () => {
  const at = new Date(2026, 10, 12, 14, 2).getTime() / 1000;
  const account = (over: Partial<EventAccount> = {}): EventAccount => ({
    portfolio: { state: 'read', value: 2_000_000_000, readAt: at },
    positions: { state: 'read', holdsAny: false, readAt: at },
    bankroll: { source: 'portfolio', value: 2_000_000_000 },
    settings: 'read',
    ...over,
  });

  it('says a typed bankroll was typed, whatever the portfolio read did', () => {
    const p = bankrollPart(account({ bankroll: { source: 'typed', value: 5_000_000_000 }, portfolio: { state: 'failed', value: null, readAt: null } }));
    expect(p.text).toBe('Bankroll $5,000 typed');
    expect(p.tone).toBe('normal');
  });

  it("says the portfolio value with the time it was read", () => {
    const p = bankrollPart(account());
    expect(p.text).toBe('Portfolio $2,000, read 14:02');
    expect(p.tone).toBe('normal');
  });

  it('says a failed or keyless read with no number, even when an old value and time are still set', () => {
    const failed = bankrollPart(account({ bankroll: null, portfolio: { state: 'failed', value: 2_000_000_000, readAt: at } }));
    expect(failed.text).toBe("Bankroll: the portfolio value couldn't be read");
    expect(failed.tone).toBe('warning');
    expect(failed.text).not.toContain('2,000');
    expect(failed.title).not.toContain('2,000');
    const noKey = bankrollPart(account({ bankroll: null, portfolio: { state: 'no-key', value: 2_000_000_000, readAt: at } }));
    expect(noKey.text).toContain('read key');
    expect(noKey.text).not.toContain('2,000');
  });

  it('does not claim Kelly sizes against a portfolio bankroll that arrives with a read that is not good', () => {
    const p = bankrollPart(account({ portfolio: { state: 'failed', value: 2_000_000_000, readAt: at } }));
    expect(p.text).not.toContain('2,000');
    expect(`${p.text} ${p.title}`).not.toContain('Kelly sizes against it');
  });

  it('says the settings are being read before anything else about the bankroll', () => {
    for (const bankroll of [null, { source: 'typed', value: 5_000_000_000 }, { source: 'portfolio', value: 2_000_000_000 }] as const) {
      const p = bankrollPart(account({ settings: 'reading', bankroll }));
      expect(p.text).toBe('Reading your settings…');
      expect(p.tone).toBe('secondary');
      expect(p.title).toContain('Kelly');
      expect(p.text + p.title).not.toMatch(/[0-9$]/); // no bankroll figure, typed or from the portfolio
    }
    expect(bankrollPart(account({ settings: 'reading', bankroll: null, portfolio: { state: 'no-key', value: null, readAt: null } })).text).toBe('Reading your settings…');
    expect(bankrollPart(account()).text).toBe('Portfolio $2,000, read 14:02');
  });

  it('says why there is no bankroll', () => {
    const none = (state: 'reading' | 'read' | 'failed' | 'no-key') => bankrollPart(account({ bankroll: null, portfolio: { state, value: null, readAt: null } }));
    expect(none('no-key').text).toBe('Bankroll: needs the read key');
    expect(none('failed').text).toBe("Bankroll: the portfolio value couldn't be read");
    expect(none('reading').tone).toBe('secondary');
    expect(none('read').text).toBe('No bankroll');
  });

  it('says what the positions read found, and when', () => {
    expect(positionsPart(account()).text).toBe('No positions in this event, read 14:02');
    expect(positionsPart(account({ positions: { state: 'read', holdsAny: true, readAt: at } })).text).toBe('Holds a position: no Kelly size, read 14:02');
    expect(positionsPart(account({ positions: { state: 'read', holdsAny: true, readAt: at } })).tone).toBe('warning');
  });

  it('says a positions read failed or is missing its key, and shows no earlier answer as current', () => {
    const failed = positionsPart(account({ positions: { state: 'failed', holdsAny: false, readAt: at } }));
    expect(failed.text).toBe("Positions couldn't be read");
    expect(failed.tone).toBe('warning');
    expect(positionsPart(account({ positions: { state: 'no-key', holdsAny: null, readAt: null } })).text).toBe('Needs the read key');
    expect(positionsPart(account({ positions: { state: 'reading', holdsAny: false, readAt: at } })).text).toBe('Reading positions…');
  });

  it('turns Refresh off while its request is out', () => {
    expect(refreshButton(false)).toMatchObject({ label: 'Refresh', disabled: false });
    expect(refreshButton(true).disabled).toBe(true);
  });
});
