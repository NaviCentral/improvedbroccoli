import { MAX_PROBABILITY_VALUES, type EventGridMarket } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import {
  activityTotals,
  blurSaves,
  canScale,
  cellActivity,
  confirmSaved,
  editDecision,
  excludedNote,
  FULL,
  ladderBreakNote,
  ladderBreaks,
  methodNote,
  METHOD_OPTIONS,
  mineLock,
  mineSum,
  mineSumLine,
  overlaySaved,
  ownerNotes,
  ownerText,
  parseOwnerPercent,
  percentText,
  probabilityHeading,
  scalable,
  scaleButton,
  scaleCancelledText,
  scaleRequests,
  scaleToFull,
  settleConfirmed,
  withActivity,
  type CellActivity,
} from './owner-probabilities-model';

const m = (ticker: string, mine: number | null, strikeLo: number | null = null, strikeHi: number | null = null): Pick<EventGridMarket, 'ticker' | 'mine' | 'strikeLo' | 'strikeHi'> => ({ ticker, mine, strikeLo, strikeHi });
const tenths = (input: string): number | string => {
  const p = parseOwnerPercent(input);
  return p.kind === 'value' ? p.tenths : p.kind;
};

describe("reading what was typed into a Mine cell", () => {
  it('reads a percentage with one decimal, leniently: blanks, a percent sign, a comma for the point', () => {
    expect(tenths('45.5')).toBe(455);
    expect(tenths('45.5%')).toBe(455);
    expect(tenths(' 45,5 ')).toBe(455);
    expect(tenths('45')).toBe(450);
    expect(tenths(' 45 % ')).toBe(450);
    expect(tenths('.5')).toBe(5);
    expect(tenths('45.')).toBe(450);
    expect(tenths('007.5')).toBe(75);
  });

  it('accepts the whole range, 0 to 100, and nothing beyond it', () => {
    expect(tenths('0')).toBe(0);
    expect(tenths('0.0')).toBe(0);
    expect(tenths('-0')).toBe(0);
    expect(tenths('100')).toBe(1000);
    expect(tenths('100.0')).toBe(1000);
    expect(tenths('100.1')).toBe('invalid');
    expect(tenths('101')).toBe('invalid');
    expect(tenths('99999999999999999999')).toBe('invalid');
    expect(tenths('-0.1')).toBe('invalid');
    expect(tenths('-5')).toBe('invalid');
    expect(tenths('-99999999999999999999')).toBe('invalid');
  });

  it('refuses more than one decimal, never rounding, even when the extra digits are zeros', () => {
    for (const text of ['45.55', '45.50', '0.05', '45,55', '1,000']) expect(tenths(text), text).toBe('invalid');
  });

  it('refuses what is not a number, and says why in a short reason', () => {
    for (const text of ['abc', '4 5', '45.5.5', '4,5,5', '--5', '+5', '%', '.', '-', '1e2', '45%%', '45.5 percent', '٤٥']) expect(tenths(text), text).toBe('invalid');
    const bad = parseOwnerPercent('abc');
    expect(bad.kind === 'invalid' && bad.reason).toContain('Not a number');
    const high = parseOwnerPercent('150');
    expect(high.kind === 'invalid' && high.reason).toContain('above 100');
    const low = parseOwnerPercent('-3');
    expect(low.kind === 'invalid' && low.reason).toContain('below 0');
    const fine = parseOwnerPercent('45.55');
    expect(fine.kind === 'invalid' && fine.reason).toContain('One decimal');
  });

  it('reads an empty or blank cell as clearing the value', () => {
    expect(parseOwnerPercent('')).toEqual({ kind: 'clear' });
    expect(parseOwnerPercent('   ')).toEqual({ kind: 'clear' });
  });

  it('shows a value with one decimal and no sign, and writes it back the way it was typed', () => {
    expect(ownerText(455)).toBe('45.5');
    expect(ownerText(450)).toBe('45.0');
    expect(ownerText(0)).toBe('0.0');
    expect(ownerText(1000)).toBe('100.0');
    expect(ownerText(5)).toBe('0.5');
    expect(ownerText(null)).toBe('');
    for (const v of [0, 5, 455, 999, 1000]) expect(tenths(ownerText(v))).toBe(v);
    expect(percentText(975)).toBe('97.5%');
    expect(percentText(1000)).toBe('100%');
  });
});

describe('what leaving a cell does', () => {
  it('sends nothing when the value is what is already saved, whether or not it was typed the same way', () => {
    expect(editDecision('45.5', 455)).toEqual({ kind: 'unchanged' });
    expect(editDecision(' 45,5% ', 455)).toEqual({ kind: 'unchanged' });
    expect(editDecision('', null)).toEqual({ kind: 'unchanged' });
  });

  it('saves a new value, and a cleared cell as null', () => {
    expect(editDecision('46', 455)).toEqual({ kind: 'save', value: 460 });
    expect(editDecision('0', null)).toEqual({ kind: 'save', value: 0 }); // zero is a value, not an empty cell
    expect(editDecision('', 455)).toEqual({ kind: 'save', value: null });
  });

  it('refuses a bad value in place, with its reason, and sends nothing', () => {
    const d = editDecision('abc', 455);
    expect(d.kind).toBe('invalid');
    expect(editDecision('120', null).kind).toBe('invalid');
  });

  it("locks a cell while the owner's file can't be read, or on a market that doesn't pay $1", () => {
    expect(mineLock({ state: 'ready' }, 'one-dollar')).toBeNull();
    expect(mineLock({ state: 'failed' }, 'one-dollar')).toContain("couldn't be read");
    expect(mineLock({ state: 'loading' }, 'one-dollar')).toContain('Reading your probabilities');
    expect(mineLock({ state: 'loading' }, 'one-dollar')).not.toContain("couldn't");
    expect(mineLock({ state: 'ready' }, 'fraction')).toContain("doesn't pay $1");
    expect(mineLock({ state: 'ready' }, 'unknown')).toContain("doesn't pay $1");
  });
});

describe('the sum of a bracket event', () => {
  it('adds the values in tenths, exactly, and counts the markets with none', () => {
    const sum = mineSum([m('A', 300), m('B', 450), m('C', 225), m('D', null)]);
    expect(sum).toEqual({ total: 975, set: 3, missing: 1, off: true });
    const line = mineSumLine(sum);
    expect(line.text).toBe('Mine: 97.5% of 100%');
    expect(line.flag).toBe('Not 100%');
    expect(line.missing).toBe('1 market has no value');
  });

  it('adds up exactly: tenths that would drift as floating point still make exactly 100%', () => {
    const sum = mineSum([m('A', 100), m('B', 200), m('C', 300), m('D', 400)]);
    expect(sum.total).toBe(FULL);
    expect(sum.off).toBe(false);
    expect(mineSumLine(sum).flag).toBeNull();
    expect(mineSumLine(sum).text).toBe('Mine: 100% of 100%');
    expect(mineSumLine(sum).missing).toBeNull();
  });

  it('flags nothing while there is no value at all, and says how many markets are empty', () => {
    const sum = mineSum([m('A', null), m('B', null)]);
    expect(sum).toEqual({ total: 0, set: 0, missing: 2, off: false });
    expect(mineSumLine(sum).missing).toBe('2 markets have no value');
  });

  it('flags a sum above 100% too', () => {
    expect(mineSum([m('A', 600), m('B', 600)]).off).toBe(true);
  });
});

describe('scaling to 100%', () => {
  const values = (markets: ReturnType<typeof m>[]) => scaleToFull(markets)!.map((v) => v.value);
  const total = (markets: ReturnType<typeof m>[]) => values(markets).reduce<number>((a, v) => a + (v ?? 0), 0);

  it('keeps the proportions and sums to exactly 1000, giving the leftover tenths to the largest remainders', () => {
    // 1/3 each: 333.33 ... so two floors of 333 and the last tenth goes to the first of the equal remainders.
    expect(values([m('A', 100), m('B', 100), m('C', 100)])).toEqual([334, 333, 333]);
    expect(values([m('A', 300), m('B', 450), m('C', 225)])).toEqual([308, 461, 231]); // 975 -> 1000: floors 307, 461, 230, and the two missing tenths go to the remainders 750 and 675
    expect(values([m('A', 600), m('B', 600)])).toEqual([500, 500]);
  });

  it('sums to exactly 1000 for any values, below or above 100%', () => {
    const cases = [[1, 1, 1, 1, 1, 1, 1], [7, 13, 29, 1], [999, 998, 997], [5, 0, 5], [1000, 1000, 1000, 1000, 1000], [3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3]];
    for (const c of cases) expect(total(c.map((v, i) => m(`M${i}`, v))), c.join()).toBe(1000);
  });

  it('leaves a market with no value out, and keeps a zero at zero', () => {
    const scaled = scaleToFull([m('A', 200), m('B', null), m('C', 0), m('D', 200)])!;
    expect(scaled.map((v) => v.marketTicker)).toEqual(['A', 'C', 'D']);
    expect(scaled.map((v) => v.value)).toEqual([500, 0, 500]);
  });

  it('gives the leftover tenth to the larger remainder', () => {
    // 1 and 2 of 3: 333.33 and 666.67: the leftover tenth goes to the larger remainder (the 2).
    expect(values([m('A', 1), m('B', 2)])).toEqual([333, 667]);
  });

  it('breaks a tie of remainders in favour of the larger value, then the earlier market', () => {
    // 1, 1 and 4 of 6: every share leaves the same remainder (4 of 6), so the two leftover tenths go to the 4, then to the first 1.
    expect(values([m('A', 1), m('B', 1), m('C', 4)])).toEqual([167, 166, 667]);
  });

  it("counts only the markets that pay $1, in the sum and in the scaling, and says how many were left out", () => {
    const markets = [
      { ...m('A', 300), payout: 'one-dollar' as const },
      { ...m('B', 300), payout: 'one-dollar' as const },
      { ...m('C', 400), payout: 'fraction' as const },
      { ...m('D', 100), payout: 'unknown' as const },
    ];
    const { counted, excluded } = scalable(markets);
    expect(counted.map((x) => x.ticker)).toEqual(['A', 'B']);
    expect(excluded).toBe(2);
    expect(mineSum(counted).total).toBe(600); // not 1100: the markets that don't pay $1 are not in it
    expect(scaleRequests(counted)).toEqual([[{ marketTicker: 'A', value: 500 }, { marketTicker: 'B', value: 500 }]]); // and are never sent
    expect(excludedNote(2)).toBe("2 markets not counted (they don't pay $1)");
    expect(excludedNote(1)).toBe("1 market not counted (it doesn't pay $1)");
    expect(excludedNote(0)).toBeNull();
    expect(scalable([]).excluded).toBe(0);
  });

  it('has nothing to scale with no value, or values that sum to 0', () => {
    expect(scaleToFull([m('A', null)])).toBeNull();
    expect(scaleToFull([m('A', 0), m('B', 0)])).toBeNull();
    expect(scaleToFull([])).toBeNull();
  });

  it('is offered only with a value, a sum above 0, and a sum that is not already exactly 100%', () => {
    expect(canScale(mineSum([m('A', 975)]))).toBe(true);
    expect(canScale(mineSum([m('A', 1000)]))).toBe(false);
    expect(canScale(mineSum([m('A', 600), m('B', 400)]))).toBe(false);
    expect(canScale(mineSum([m('A', 0)]))).toBe(false);
    expect(canScale(mineSum([m('A', null)]))).toBe(false);
    expect(canScale(mineSum([]))).toBe(false);
  });

  it('sends only the values that change, and splits a request over the core\'s limit into groups', () => {
    expect(scaleRequests([m('A', 500), m('B', 500)])).toEqual([]); // already 100%
    expect(scaleRequests([m('A', 100), m('B', 100)])).toEqual([[{ marketTicker: 'A', value: 500 }, { marketTicker: 'B', value: 500 }]]);
    expect(scaleRequests([m('A', 500), m('B', 250), m('C', null), m('D', 125), m('E', 125)])).toEqual([]);
    // Only the values that move are sent: a zero stays zero, and an unset market is not sent.
    expect(scaleRequests([m('A', 0), m('B', 100), m('C', 100), m('D', null)])).toEqual([[{ marketTicker: 'B', value: 500 }, { marketTicker: 'C', value: 500 }]]);
    const many = Array.from({ length: MAX_PROBABILITY_VALUES * 2 + 10 }, (_, i) => m(`M${i}`, 1));
    const groups = scaleRequests(many);
    expect(groups.map((g) => g.length)).toEqual([MAX_PROBABILITY_VALUES, MAX_PROBABILITY_VALUES, 10]);
    expect(groups.flat().reduce((a, v) => a + (v.value ?? 0), 0)).toBe(1000);
    expect(scaleRequests(many, 3)[0]).toHaveLength(3);
  });
});

describe("a threshold ladder's order check", () => {
  // "Above" markets: a floor and no cap.
  const above = (ticker: string, strike: number, mine: number | null) => m(ticker, mine, strike, null);
  const below = (ticker: string, strike: number, mine: number | null) => m(ticker, mine, null, strike);

  it('flags an "above" market that is likelier than a lower strike\'s', () => {
    const flagged = ladderBreaks([above('A70', 70, 600), above('A80', 80, 700), above('A90', 90, 300)]);
    expect([...flagged]).toEqual(['A80']);
  });

  it('flags nothing for a ladder that falls, or stays level, as the strike rises', () => {
    expect(ladderBreaks([above('A', 70, 600), above('B', 80, 500), above('C', 90, 500), above('D', 100, 100)]).size).toBe(0);
  });

  it('does not depend on the order the markets arrive in', () => {
    const flagged = ladderBreaks([above('C', 90, 300), above('B', 80, 700), above('A', 70, 600)]);
    expect([...flagged]).toEqual(['B']);
  });

  it('flags every market above a lower, smaller one, not just the first', () => {
    const flagged = ladderBreaks([above('A', 70, 100), above('B', 80, 300), above('C', 90, 200)]);
    expect([...flagged].sort()).toEqual(['B', 'C']);
  });

  it('mirrors it for "below" markets: likelier as the strike rises, so a lower strike with a higher value is flagged', () => {
    const flagged = ladderBreaks([below('B70', 70, 600), below('B80', 80, 500), below('B90', 90, 800)]);
    expect([...flagged]).toEqual(['B70']);
    expect(ladderBreaks([below('B70', 70, 100), below('B80', 80, 500), below('B90', 90, 800)]).size).toBe(0);
  });

  it('keeps the two kinds apart, and leaves out a market with no value, no strike, or both bounds', () => {
    // Only "B80" breaks an order: below 80 can't be likelier than below 90. The range, the unmarked and the unset markets are left out.
    const flagged = ladderBreaks([above('A70', 70, 100), below('B90', 90, 100), above('A80', 80, null), m('R', 900, 70, 80), m('X', 900), below('B80', 80, 150)]);
    expect([...flagged]).toEqual(['B80']);
  });

  it('compares only the markets that have a value: an unset one in the middle changes nothing', () => {
    // A70 is 100 and A90 is 50: the ladder falls, and A80, with no value, is not a 0 that would make A90 look higher.
    expect(ladderBreaks([above('A70', 70, 100), above('A80', 80, null), above('A90', 90, 50)]).size).toBe(0);
  });

  it('leaves a range out of the ladder: it is neither "above" nor "below"', () => {
    // The range 70 to 80 at 100 would make the "above 80" at 600 look like a rise, if it were counted.
    expect(ladderBreaks([m('R70-80', 100, 70, 80), above('A80', 80, 600)]).size).toBe(0);
  });

  it('never compares equal strikes', () => {
    expect(ladderBreaks([above('A', 70, 100), above('B', 70, 900)]).size).toBe(0);
  });

  it('writes a note for the marked markets, and none when nothing is marked', () => {
    expect(ladderBreakNote(new Set())).toBeNull();
    expect(ladderBreakNote(new Set(['A']))).toContain('1 marked market has');
    expect(ladderBreakNote(new Set(['A', 'B']))).toContain('2 marked markets have');
  });
});

describe('the method menu and the notes', () => {
  it('offers the four methods, power first, and keeps the probability heading short for each of them', () => {
    expect(METHOD_OPTIONS.map((o) => o.value)).toEqual(['power', 'multiplicative', 'shin', 'worst-case']);
    for (const method of ['power', 'multiplicative', 'shin', 'worst-case'] as const) expect(probabilityHeading({ kind: 'fair', method })).toBe('Fair');
    expect(probabilityHeading({ kind: 'reference' })).toBe('Ref.');
    expect(probabilityHeading({ kind: 'none', reason: 'x' })).toBe('Fair');
    expect(probabilityHeading(undefined)).toBe('Fair');
  });

  it('says a method applies once the event is proven, only when it is not', () => {
    expect(methodNote({ kind: 'proven' })).toBeNull();
    expect(methodNote({ kind: 'not-proven', reason: 'grid' })).toContain('prove the event');
  });

  it("says quietly, with no warning, that the owner's probabilities are being read", () => {
    const loading = ownerNotes({ state: 'loading', method: 'power' });
    expect(loading).toEqual([{ kind: 'loading', text: 'Reading your probabilities…' }]);
    expect(loading.some((n) => n.kind === 'failed')).toBe(false);
  });

  it("says when the owner's probabilities couldn't be read, and what a damaged file led to", () => {
    expect(ownerNotes({ state: 'ready', method: 'power' })).toEqual([]);
    const failed = ownerNotes({ state: 'failed', method: 'power' });
    expect(failed).toHaveLength(1);
    expect(failed[0]!.kind).toBe('failed');
    expect(failed[0]!.text).toContain("couldn't be read; improvedbroccoli is trying again");
    expect(failed[0]!.text).toContain('The method shown is the default');
    const restored = ownerNotes({ state: 'ready', method: 'power', notice: 'restored-from-backup' });
    expect(restored).toHaveLength(1);
    expect(restored[0]!.text).toContain('backup');
    expect(ownerNotes({ state: 'ready', method: 'power', notice: 'started-empty' })[0]!.text).toContain('no backup');
    expect(ownerNotes({ state: 'failed', method: 'shin', notice: 'started-empty' })).toHaveLength(2);
  });
});

describe('values the core confirmed saved, laid over the push', () => {
  /** Confirmed saves: each is [market, saved value, the value the push showed when it was sent]. */
  const saves = (...list: [string, number | null, number | null][]) =>
    list.reduce<ReturnType<typeof confirmSaved>>((c, [t, value, was]) => confirmSaved(c, [{ marketTicker: t, value }], [m(t, was)]), new Map());

  it('scales from the saved value, not the older pushed one that the push has not yet replaced', () => {
    // The owner saved 600 over a pushed 200 and the push still shows 200: scaling from the push would send the old proportions.
    const pushed = [m('A', 200), m('B', 100)];
    const confirmed = saves(['A', 600, 200]);
    expect(scaleRequests(overlaySaved(pushed, confirmed)).flat()).toEqual([
      { marketTicker: 'A', value: 857 },
      { marketTicker: 'B', value: 143 },
    ]);
    expect(scaleRequests(pushed).flat()[0]).toEqual({ marketTicker: 'A', value: 667 });
  });

  it('sends nothing for a value the saved one already made right', () => {
    // Pushed 300/300 but both saved as 500: nothing is left to change.
    expect(scaleRequests(overlaySaved([m('A', 300), m('B', 300)], saves(['A', 500, 300], ['B', 500, 300]))).flat()).toEqual([]);
  });

  it('overlays a cleared value as no value, and leaves other markets and the pushed array alone', () => {
    const pushed = [m('A', 200), m('B', 100)];
    expect(overlaySaved(pushed, new Map())).toBe(pushed);
    const shown = overlaySaved(pushed, saves(['A', null, 200]));
    expect(shown.map((x) => x.mine)).toEqual([null, 100]);
    expect(pushed[0]!.mine).toBe(200);
  });

  it('keeps the later save of the same market, with the values the push may still show, and never changes the map it was given', () => {
    const first = saves(['A', 100, 50]);
    const second = confirmSaved(first, [{ marketTicker: 'A', value: 300 }, { marketTicker: 'B', value: null }], [m('A', 50), m('B', 70)]);
    expect(second.get('A')).toEqual({ value: 300, was: [50, 100] });
    expect(second.get('B')).toEqual({ value: null, was: [70] });
    expect(first.get('A')).toEqual({ value: 100, was: [50] });
    expect(confirmSaved(first, [], [])).toBe(first);
  });

  it('keeps an entry while the push still shows the value it replaced', () => {
    const confirmed = saves(['A', 600, 200], ['B', null, 100]);
    expect(settleConfirmed(confirmed, [m('A', 200), m('B', 100)])).toBe(confirmed);
  });

  it('drops an entry once the push shows our saved value (it has caught up)', () => {
    const settled = settleConfirmed(saves(['A', 600, 200], ['B', null, 100]), [m('A', 600), m('B', 100)]);
    expect([...settled.keys()]).toEqual(['B']); // B's push is still the old value
    expect(settleConfirmed(settled, [m('B', null)]).size).toBe(0); // a cleared value is caught up too
  });

  it('drops an entry when the push shows a third value: someone else changed it, and the push is the truth', () => {
    const confirmed = saves(['A', 600, 200], ['B', 400, null]);
    const settled = settleConfirmed(confirmed, [m('A', 350), m('B', 100)]);
    expect(settled.size).toBe(0);
    // And the overlay then shows the push, so Scale doesn't overwrite the newer value.
    const pushed = [m('A', 350), m('B', 100)];
    expect(overlaySaved(pushed, settled)).toBe(pushed);
  });

  it('still keeps an entry for the earlier save of a market saved twice before the push caught up', () => {
    const twice = saves(['A', 100, 50], ['A', 300, 100]);
    expect(settleConfirmed(twice, [m('A', 50)])).toBe(twice); // the original value
    expect(settleConfirmed(twice, [m('A', 100)])).toBe(twice); // the first save's push, which the second is behind
    expect(settleConfirmed(twice, [m('A', 300)]).size).toBe(0);
    expect(settleConfirmed(twice, [m('A', 777)]).size).toBe(0);
  });

  it('after A saved as B and then back as A, keeps the entry while the push shows B, and drops it once the push shows A', () => {
    // The saved value A is also among the values the push may still show (it was the first one), so only the saved-value check can tell
    // that the push has caught up with the second save.
    const roundTrip = saves(['A', 600, 200], ['A', 200, 600]);
    expect(roundTrip.get('A')).toEqual({ value: 200, was: [200, 600] });
    expect(settleConfirmed(roundTrip, [m('A', 600)])).toBe(roundTrip); // the first save's push: still behind the second
    expect(settleConfirmed(roundTrip, [m('A', 200)]).size).toBe(0); // the saved value is back: caught up
  });

  it('keeps an entry for a market the push does not list, and returns the same map when nothing goes', () => {
    const confirmed = saves(['A', 600, 200]);
    expect(settleConfirmed(confirmed, [m('Z', 600)])).toBe(confirmed);
    const none = new Map();
    expect(settleConfirmed(none, [m('A', 1)])).toBe(none);
  });
});

describe('what the Mine cells are doing', () => {
  it('has no entry for a cell at rest, and holds the row order only for a focused one', () => {
    expect(cellActivity({ focused: false, draft: false, sending: false })).toBeNull();
    expect(cellActivity({ focused: true, draft: false, sending: false })).toEqual({ hold: true, draft: false, sending: false });
    // An unfocused draft (an invalid entry left red) doesn't hold the order.
    expect(cellActivity({ focused: false, draft: true, sending: false })).toEqual({ hold: false, draft: true, sending: false });
    expect(cellActivity({ focused: false, draft: false, sending: true })).toEqual({ hold: false, draft: false, sending: true });
  });

  it('adds, changes and removes one market, giving back the same object when nothing changed', () => {
    const rest: Readonly<Record<string, CellActivity>> = {};
    const typing: CellActivity = { hold: true, draft: true, sending: false };
    const one = withActivity(rest, 'A', typing);
    expect(one).toEqual({ A: typing });
    expect(withActivity(one, 'A', { ...typing })).toBe(one);
    expect(withActivity(one, 'B', null)).toBe(one);
    const two = withActivity(one, 'B', { hold: false, draft: false, sending: true });
    expect(Object.keys(two)).toEqual(['A', 'B']);
    expect(withActivity(two, 'A', null)).toEqual({ B: { hold: false, draft: false, sending: true } });
    expect(rest).toEqual({});
  });

  it('totals what any cell is doing', () => {
    expect(activityTotals({})).toEqual({ holding: false, drafting: false, sending: false });
    expect(
      activityTotals({
        A: { hold: false, draft: true, sending: false },
        B: { hold: false, draft: false, sending: true },
      }),
    ).toEqual({ holding: false, drafting: true, sending: true });
    expect(activityTotals({ A: { hold: true, draft: false, sending: false } }).holding).toBe(true);
  });
});

describe('whether leaving a cell saves it', () => {
  it('saves when the owner moved the focus inside improvedbroccoli, whether or not it went to another element', () => {
    expect(blurSaves({ connected: true, windowFocused: true, disabled: false })).toBe(true);
  });

  it('keeps the draft when the owner left improvedbroccoli, the row went away, or the box was switched off', () => {
    expect(blurSaves({ connected: true, windowFocused: false, disabled: false })).toBe(false);
    expect(blurSaves({ connected: false, windowFocused: true, disabled: false })).toBe(false);
    expect(blurSaves({ connected: true, windowFocused: true, disabled: true })).toBe(false);
  });
});

describe('the Scale button', () => {
  const sumOf = (...v: (number | null)[]) => mineSum(v.map((x, i) => m(`M${i}`, x)));
  const base = { ownerState: 'ready' as const, saving: false, drafting: false, queued: false, sum: sumOf(600, 300) };

  it('is on with something to scale, and says what it does', () => {
    const b = scaleButton(base);
    expect(b).toMatchObject({ label: 'Scale to 100%', disabled: false });
    expect(b.title).toContain('exactly 100%');
  });

  it('says "Scaling after the save…" only while a remembered click is waiting for a save', () => {
    expect(scaleButton({ ...base, saving: true, queued: true }).label).toBe('Scaling after the save…');
    expect(scaleButton({ ...base, saving: true, queued: false }).label).toBe('Scale to 100%');
    // Saves in, the click not yet run or already dropped: plain again.
    expect(scaleButton({ ...base, saving: false, queued: true }).label).toBe('Scale to 100%');
    // Nothing to scale and nothing saving: never the waiting words, in the label or the title.
    const nothing = scaleButton({ ...base, sum: sumOf(1000), queued: true });
    expect(nothing.label).toBe('Scale to 100%');
    expect(nothing.title).not.toContain('Waiting');
  });

  it('only looks off while saving (it must take the click), and is really off with nothing to scale', () => {
    expect(scaleButton({ ...base, saving: true }).disabled).toBe(false);
    expect(scaleButton({ ...base, sum: sumOf(1000) }).disabled).toBe(true);
    expect(scaleButton({ ...base, sum: sumOf(1000) }).title).toContain('already add up to 100%');
    expect(scaleButton({ ...base, sum: sumOf(null, null) }).title).toContain('no value is entered');
    expect(scaleButton({ ...base, sum: sumOf(0, 0) }).title).toContain('add up to 0%');
  });

  it('stays on with an unsaved typed value, because the click is what names it', () => {
    const b = scaleButton({ ...base, drafting: true, sum: sumOf(1000) });
    expect(b.disabled).toBe(false);
    expect(b.title).toContain("isn't saved yet");
  });

  it("is really off while the owner's file isn't ready, with a reason for each state", () => {
    expect(scaleButton({ ...base, ownerState: 'loading', saving: true }).disabled).toBe(true);
    expect(scaleButton({ ...base, ownerState: 'loading' }).title).toContain('read');
    expect(scaleButton({ ...base, ownerState: 'failed' }).title).toContain("couldn't be read");
    expect(scaleButton({ ...base, ownerState: undefined }).disabled).toBe(true);
  });

  it('words a dropped click as a cancellation with its reason', () => {
    expect(scaleCancelledText('Not saved: disk full')).toBe('Scale cancelled: Not saved: disk full');
  });
});
