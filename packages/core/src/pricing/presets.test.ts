import { describe, expect, it } from 'vitest';
import type { PayoffLeg } from './payoff';
import { buildFloor, candidateBuilds, inTarget, narrowRuns, resolveTarget, type PresetKind } from './presets';
import { outcomePieces, type Outcome } from './threshold';

// Every value is invented. Money is in $0.000001 units: one 0.01 contract pays 10_000.

const Q = 200; // two contracts
const PAY = Q * 10_000; // what a build pays more on its target than off it

function strike(ticker: string, strikeType: string, floor: string | null, cap: string | null) {
  return { ticker, strikeType, floorStrike: floor, capStrike: cap, unreadable: [] as string[] };
}

function pieces(markets: ReturnType<typeof strike>[]): Outcome[] {
  const o = outcomePieces(markets);
  if (o === null) throw new Error('no outcomes');
  return o;
}

const R = (lower: string | null, upper: string | null) => ({
  lower: lower === null ? null : { value: lower, inclusive: true },
  upper: upper === null ? null : { value: upper, inclusive: false },
});

// A bracket line of six outcomes, one market each, in line order.
const BRACKET: Outcome[] = [0, 1, 2, 3, 4, 5].map((i) => ({ range: R(String(i * 10), String(i * 10 + 10)), yes: [`B${i}`] }));
// "Above" ladder: outcome i is held by A10 .. A(10 i).
const ABOVE = pieces([10, 20, 30, 40, 50].map((x) => strike(`A${x}`, 'greater', String(x), null)));
// "Below" ladder: outcome i is held by L(10 (i + 1)) .. L50.
const BELOW = pieces([10, 20, 30, 40, 50].map((x) => strike(`L${x}`, 'less', null, String(x))));

const yes = (ticker: string): PayoffLeg => ({ ticker, side: 'yes', quantity: Q });
const no = (ticker: string): PayoffLeg => ({ ticker, side: 'no', quantity: Q });
const target = (kind: PresetKind, from: number | null, to: number | null, n = 6) => {
  const t = resolveTarget(kind, from, to, n, null);
  if (t === null) throw new Error('no target');
  return inTarget(t, n);
};
const legsOf = (builds: PayoffLeg[][]) => builds.map((b) => b.map((l) => `${l.side}:${l.ticker}`));

describe('the test lines', () => {
  it('have six outcomes each', () => {
    expect(BRACKET).toHaveLength(6);
    expect(ABOVE).toHaveLength(6);
    expect(BELOW).toHaveLength(6);
    expect(ABOVE.map((o) => o.yes.length)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(BELOW.map((o) => o.yes.length)).toEqual([5, 4, 3, 2, 1, 0]);
  });
});

describe('resolveTarget', () => {
  // Median edge: .1 + .1 + .2 = .4 below edge 3, .6 below edge 4. Most likely outcome: 2.
  const p = [0.1, 0.1, 0.2, 0.2, 0.2, 0.2];
  const likely = [0.05, 0.15, 0.5, 0.1, 0.1, 0.1];

  it('uses the ends a kind uses and fills in the ones it ignores', () => {
    expect(resolveTarget('above', 3, 1, 6, null)).toEqual({ from: 3, to: 5, invert: false });
    expect(resolveTarget('below', 1, 3, 6, null)).toEqual({ from: 0, to: 3, invert: false });
    expect(resolveTarget('inside', 1, 3, 6, null)).toEqual({ from: 1, to: 3, invert: false });
    expect(resolveTarget('outside', 1, 3, 6, null)).toEqual({ from: 1, to: 3, invert: true });
    expect(resolveTarget('not', 2, 99, 6, null)).toEqual({ from: 2, to: 2, invert: true });
  });

  it('defaults a level to the median edge, from the market probabilities', () => {
    expect(resolveTarget('above', null, null, 6, p)).toEqual({ from: 4, to: 5, invert: false });
    // The outcomes below the same edge: 0..3.
    expect(resolveTarget('below', null, null, 6, p)).toEqual({ from: 0, to: 3, invert: false });
  });

  it('reads exactly one half as reaching it', () => {
    expect(resolveTarget('above', null, null, 4, [0.25, 0.25, 0.25, 0.25])?.from).toBe(2);
  });

  it('reads a sum that float rounding leaves just under one half as reaching it', () => {
    const rounded = [0.1, 0.35, 0.05, 0.2, 0.15, 0.15];
    expect(0.1 + 0.35 + 0.05).toBeLessThan(0.5); // 0.49999999999999994
    expect(resolveTarget('above', null, null, 6, rounded)?.from).toBe(3);
    expect(resolveTarget('below', null, null, 6, rounded)?.to).toBe(2);
  });

  it('never takes the edge after the last outcome, when the half is only reached by the last one', () => {
    expect(resolveTarget('above', null, null, 6, [0, 0, 0, 0, 0, 1])).toEqual({ from: 5, to: 5, invert: false });
    expect(resolveTarget('below', null, null, 6, [0, 0, 0, 0, 0, 1])).toEqual({ from: 0, to: 4, invert: false });
  });

  it('takes the lowest outcome on a tie for the most likely', () => {
    const tie = [0.1, 0.4, 0.1, 0.4, 0.05, 0.05];
    expect(resolveTarget('not', null, null, 6, tie)).toEqual({ from: 1, to: 1, invert: true });
    expect(resolveTarget('inside', null, null, 6, tie)).toEqual({ from: 0, to: 2, invert: false });
  });

  it('defaults a range to the most likely outcome and one on each side, cut at the ends', () => {
    expect(resolveTarget('inside', null, null, 6, likely)).toEqual({ from: 1, to: 3, invert: false });
    expect(resolveTarget('outside', null, null, 6, likely)).toEqual({ from: 1, to: 3, invert: true });
    expect(resolveTarget('inside', null, null, 6, [0.6, 0.1, 0.1, 0.1, 0.05, 0.05])).toEqual({ from: 0, to: 1, invert: false });
    expect(resolveTarget('inside', null, null, 6, [0.05, 0.05, 0.1, 0.1, 0.1, 0.6])).toEqual({ from: 4, to: 5, invert: false });
  });

  it('defaults "not" to the most likely outcome', () => {
    expect(resolveTarget('not', null, null, 6, likely)).toEqual({ from: 2, to: 2, invert: true });
  });

  it("falls back to the line's middle without usable probabilities", () => {
    const unusable: Array<readonly number[] | null> = [
      null,
      [0.5, 0.5],
      [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.5], // more probabilities than outcomes
      [0.1, 0.1, 0.1, 0.1, 0.1, Number.NaN],
      [0.1, 0.1, 0.1, 0.1, 0.1, Infinity],
    ];
    for (const m of unusable) {
      expect(resolveTarget('above', null, null, 6, m)).toEqual({ from: 3, to: 5, invert: false });
      expect(resolveTarget('below', null, null, 6, m)).toEqual({ from: 0, to: 2, invert: false });
      expect(resolveTarget('inside', null, null, 6, m)).toEqual({ from: 2, to: 4, invert: false });
      expect(resolveTarget('not', null, null, 6, m)).toEqual({ from: 3, to: 3, invert: true });
    }
  });

  it('keeps every default valid for its kind', () => {
    // 'above' never at 0, 'below' never on the last outcome, whatever the market says.
    expect(resolveTarget('above', null, null, 6, [1, 0, 0, 0, 0, 0])?.from).toBe(1);
    expect(resolveTarget('below', null, null, 6, [1, 0, 0, 0, 0, 0])?.to).toBe(0);
    expect(resolveTarget('above', null, null, 6, [0, 0, 0, 0, 0, 0])?.from).toBe(5);
    expect(resolveTarget('below', null, null, 6, [0, 0, 0, 0, 0, 0])?.to).toBe(4);
    expect(resolveTarget('above', null, null, 2, null)).toEqual({ from: 1, to: 1, invert: false });
    expect(resolveTarget('below', null, null, 2, null)).toEqual({ from: 0, to: 0, invert: false });
    // A range with one end given keeps from <= to.
    expect(resolveTarget('inside', 5, null, 6, null)).toEqual({ from: 5, to: 5, invert: false });
    expect(resolveTarget('inside', null, 0, 6, null)).toEqual({ from: 0, to: 0, invert: false });
    // A default range never takes the whole of a short line; one given end is kept.
    expect(resolveTarget('inside', null, null, 2, null)).toEqual({ from: 0, to: 0, invert: false });
    expect(resolveTarget('inside', null, null, 3, null)).toEqual({ from: 0, to: 1, invert: false });
    expect(resolveTarget('inside', 0, null, 3, [0.1, 0.8, 0.1])).toEqual({ from: 0, to: 1, invert: false });
    expect(resolveTarget('inside', null, 2, 3, [0.1, 0.8, 0.1])).toEqual({ from: 1, to: 2, invert: false });
    expect(resolveTarget('inside', 0, 2, 3, null)).toBeNull();
    // Whatever the line and the probabilities, a default target leaves some outcome out and holds some.
    for (const kind of ['above', 'below', 'inside', 'outside', 'not'] as const) {
      for (let n = 2; n <= 8; n++) {
        const t = resolveTarget(kind, null, null, n, null);
        expect(t).not.toBeNull();
        const flags = inTarget(t!, n);
        expect(flags.some((f) => f)).toBe(true);
        expect(flags.some((f) => !f)).toBe(true);
      }
    }
  });

  it('rejects settings that are not whole indexes inside the line', () => {
    expect(resolveTarget('inside', 1.5, 3, 6, null)).toBeNull();
    expect(resolveTarget('inside', 1, Number.NaN, 6, null)).toBeNull();
    expect(resolveTarget('inside', -1, 3, 6, null)).toBeNull();
    expect(resolveTarget('inside', 1, 6, 6, null)).toBeNull();
    expect(resolveTarget('outside', 1, 9, 6, null)).toBeNull();
    expect(resolveTarget('not', 6, null, 6, null)).toBeNull();
    expect(resolveTarget('not', -1, null, 6, null)).toBeNull();
    expect(resolveTarget('not', 2.5, null, 6, null)).toBeNull();
    expect(resolveTarget('above', 2.5, null, 6, null)).toBeNull();
    expect(resolveTarget('below', null, 1.5, 6, null)).toBeNull();
  });

  it('rejects a run that is backwards, or leaves nothing outside it', () => {
    expect(resolveTarget('inside', 4, 2, 6, null)).toBeNull();
    expect(resolveTarget('outside', 4, 2, 6, null)).toBeNull();
    expect(resolveTarget('inside', 0, 5, 6, null)).toBeNull();
    expect(resolveTarget('outside', 0, 5, 6, null)).toBeNull();
  });

  it('rejects a level that would be every outcome', () => {
    expect(resolveTarget('above', 0, null, 6, null)).toBeNull();
    expect(resolveTarget('above', 6, null, 6, null)).toBeNull();
    expect(resolveTarget('below', null, 5, 6, null)).toBeNull();
    expect(resolveTarget('below', null, -1, 6, null)).toBeNull();
    expect(resolveTarget('above', 5, null, 6, null)).not.toBeNull();
    expect(resolveTarget('below', null, 4, 6, null)).not.toBeNull();
  });

  it('rejects a line of fewer than two outcomes, or a size that is not whole', () => {
    for (const kind of ['above', 'below', 'inside', 'outside', 'not'] as const) {
      expect(resolveTarget(kind, 0, 0, 1, null)).toBeNull();
      expect(resolveTarget(kind, null, null, 0, null)).toBeNull();
      expect(resolveTarget(kind, null, null, 2.5, null)).toBeNull();
    }
  });
});

describe('inTarget', () => {
  it('marks the run, or everything but it', () => {
    expect(inTarget({ from: 1, to: 2, invert: false }, 5)).toEqual([false, true, true, false, false]);
    expect(inTarget({ from: 1, to: 2, invert: true }, 5)).toEqual([true, false, false, true, true]);
    expect(inTarget({ from: 4, to: 4, invert: true }, 5)).toEqual([true, true, true, true, false]);
  });
});

describe('candidateBuilds on a bracket event', () => {
  it('lists YES on the target outcomes, then NO on the others', () => {
    const builds = candidateBuilds('bracket', BRACKET, target('inside', 1, 3), Q);
    expect(legsOf(builds)).toEqual([
      ['yes:B1', 'yes:B2', 'yes:B3'],
      ['no:B0', 'no:B4', 'no:B5'],
    ]);
    expect(builds.flat().every((l) => l.quantity === Q)).toBe(true);
  });

  it('builds a level and the outside of a range the same way', () => {
    expect(legsOf(candidateBuilds('bracket', BRACKET, target('above', 4, null), Q))).toEqual([
      ['yes:B4', 'yes:B5'],
      ['no:B0', 'no:B1', 'no:B2', 'no:B3'],
    ]);
    expect(legsOf(candidateBuilds('bracket', BRACKET, target('below', null, 2), Q))).toEqual([
      ['yes:B0', 'yes:B1', 'yes:B2'],
      ['no:B3', 'no:B4', 'no:B5'],
    ]);
    expect(legsOf(candidateBuilds('bracket', BRACKET, target('outside', 1, 3), Q))).toEqual([
      ['yes:B0', 'yes:B4', 'yes:B5'],
      ['no:B1', 'no:B2', 'no:B3'],
    ]);
  });

  it('builds "not this outcome" as one NO leg, and as YES on all the others', () => {
    expect(legsOf(candidateBuilds('bracket', BRACKET, target('not', 2, null), Q))).toEqual([
      ['yes:B0', 'yes:B1', 'yes:B3', 'yes:B4', 'yes:B5'],
      ['no:B2'],
    ]);
  });

  it('accepts every build with its floor: 0 for YES, one less than the NO legs for NO', () => {
    // YES on the target: nothing paid off it. NO on the k outcomes outside the target: off the target one of the k legs loses,
    // so k − 1 legs pay; on it all k pay.
    const cases: Array<[PresetKind, number | null, number | null, number]> = [
      ['inside', 1, 3, 3], // NO legs: B0, B4, B5
      ['above', 4, null, 4],
      ['below', null, 2, 3],
      ['outside', 1, 3, 3],
      ['not', 2, null, 1],
    ];
    for (const [kind, from, to, noLegs] of cases) {
      const t = target(kind, from, to);
      const [yesBuild, noBuild] = candidateBuilds('bracket', BRACKET, t, Q);
      expect(buildFloor(BRACKET, yesBuild!, t, Q)).toBe(0);
      expect(noBuild).toHaveLength(noLegs);
      expect(buildFloor(BRACKET, noBuild!, t, Q)).toBe((noLegs - 1) * PAY);
    }
  });

  it('works on a gap: an outcome no market holds can be in the target for NO only, or outside it for YES only', () => {
    const gap: Outcome[] = [
      { range: R('0', '10'), yes: ['B0'] },
      { range: R('10', '20'), yes: [] },
      { range: R('20', '30'), yes: ['B2'] },
    ];
    const inGap = [false, true, false];
    expect(legsOf(candidateBuilds('bracket', gap, inGap, Q))).toEqual([['no:B0', 'no:B2']]);
    const outsideGap = [true, false, false];
    expect(legsOf(candidateBuilds('bracket', gap, outsideGap, Q))).toEqual([['yes:B0']]);
  });

  it('offers a YES build only when its markets hold every target outcome, and a NO build only when they hold every outcome outside', () => {
    const gap: Outcome[] = [
      { range: R('0', '10'), yes: ['B0'] },
      { range: R('10', '20'), yes: [] },
      { range: R('20', '30'), yes: ['B2'] },
    ];
    // B0 resolves YES only inside the target, but no market holds outcome 1: no YES build; NO on B2 holds the one outcome outside.
    expect(legsOf(candidateBuilds('bracket', gap, [true, true, false], Q))).toEqual([['no:B2']]);
  });

  it('gives nothing for a target that does not match the line', () => {
    expect(candidateBuilds('bracket', BRACKET, [true, false], Q)).toEqual([]);
    expect(candidateBuilds('bracket', BRACKET, [false, false, false, false, false, false], Q)).toEqual([]);
    expect(candidateBuilds('bracket', BRACKET, [true, true, true, true, true, true], Q)).toEqual([]);
    expect(candidateBuilds('threshold', ABOVE, [true, true, true, true, true, true], Q)).toEqual([]);
  });
});

describe('candidateBuilds on a threshold ladder', () => {
  it('uses one market where the target reaches an end of the line ("above" markets)', () => {
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('above', 3, null), Q))).toEqual([['yes:A30']]);
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('below', null, 2), Q))).toEqual([['no:A30']]);
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('inside', 4, 5), Q))).toEqual([['yes:A40']]);
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('inside', 0, 1), Q))).toEqual([['no:A20']]);
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('outside', 0, 1), Q))).toEqual([['yes:A20']]);
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('outside', 4, 5), Q))).toEqual([['no:A40']]);
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('not', 0, null), Q))).toEqual([['yes:A10']]);
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('not', 5, null), Q))).toEqual([['no:A50']]);
  });

  it('uses the markets at both edges for a range or its outside', () => {
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('inside', 2, 3), Q))).toEqual([['yes:A20', 'no:A40']]);
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('outside', 2, 3), Q))).toEqual([['yes:A40', 'no:A20']]);
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('not', 3, null), Q))).toEqual([['yes:A40', 'no:A30']]);
    expect(legsOf(candidateBuilds('threshold', ABOVE, target('not', 1, null), Q))).toEqual([['yes:A20', 'no:A10']]);
  });

  it('handles a ladder of "below" markets the same way', () => {
    expect(legsOf(candidateBuilds('threshold', BELOW, target('below', null, 2), Q))).toEqual([['yes:L30']]);
    expect(legsOf(candidateBuilds('threshold', BELOW, target('above', 3, null), Q))).toEqual([['no:L30']]);
    expect(legsOf(candidateBuilds('threshold', BELOW, target('inside', 2, 3), Q))).toEqual([['yes:L40', 'no:L20']]);
    expect(legsOf(candidateBuilds('threshold', BELOW, target('outside', 2, 3), Q))).toEqual([['yes:L20', 'no:L40']]);
    expect(legsOf(candidateBuilds('threshold', BELOW, target('not', 3, null), Q))).toEqual([['yes:L30', 'no:L40']]);
  });

  it('lists the single YES legs before the single NO legs', () => {
    // A mixed ladder: L30 resolves YES below 30, A30 at 30 and above.
    const mixed: Outcome[] = [
      { range: R(null, '30'), yes: ['L30'] },
      { range: R('30', null), yes: ['A30'] },
    ];
    expect(legsOf(candidateBuilds('threshold', mixed, [false, true], Q))).toEqual([['yes:A30'], ['no:L30']]);
    expect(legsOf(candidateBuilds('threshold', mixed, [true, false], Q))).toEqual([['yes:L30'], ['no:A30']]);
  });

  it('leaves a market that resolves YES on every outcome out of the pairs', () => {
    // K resolves YES everywhere: YES on M with NO on K pays what YES on M pays, so it adds no build of its own.
    const constant: Outcome[] = [
      { range: R('0', '10'), yes: ['K'] },
      { range: R('10', '20'), yes: ['K', 'M'] },
      { range: R('20', '30'), yes: ['K'] },
    ];
    expect(legsOf(candidateBuilds('threshold', constant, [false, true, false], Q))).toEqual([['yes:M']]);
  });

  it('offers no pair whose outside outcomes pay unevenly, even when the inside pays one size more than the first of them', () => {
    // YES on A with NO on B pays 1 size on outcome 0, 2 on outcome 1 (the target) and 0 on outcome 2.
    const uneven: Outcome[] = [
      { range: R('0', '10'), yes: ['A', 'B'] },
      { range: R('10', '20'), yes: ['A'] },
      { range: R('20', '30'), yes: ['B'] },
    ];
    // Only NO on B fits; the pair is left out.
    expect(legsOf(candidateBuilds('threshold', uneven, [false, true, false], Q))).toEqual([['no:B']]);
  });

  // What a build pays on outcome i, worked out from the outcomes' YES lists alone: PAY per leg that wins there.
  const paysAt = (line: Outcome[], build: PayoffLeg[], i: number): number =>
    build.reduce((sum, l) => sum + ((line[i]!.yes.includes(l.ticker) === (l.side === 'yes')) ? PAY : 0), 0);

  /** Every target the sweeps use: each inside and outside run, and each above, below and not target. */
  function sweptTargets(): boolean[][] {
    const all: boolean[][] = [];
    for (let a = 0; a < 6; a++) {
      for (let b = a; b < 6; b++) {
        for (const kind of ['inside', 'outside'] as const) {
          const t = resolveTarget(kind, a, b, 6, null);
          if (t !== null) all.push(inTarget(t, 6));
        }
      }
      for (const t of [resolveTarget('above', a, null, 6, null), resolveTarget('below', null, a, 6, null), resolveTarget('not', a, null, 6, null)]) {
        if (t !== null) all.push(inTarget(t, 6));
      }
    }
    return all;
  }

  it('accepts every build of every target, with the floor its legs pay on the outside outcomes', () => {
    for (const line of [ABOVE, BELOW]) {
      for (const flags of sweptTargets()) {
        const builds = candidateBuilds('threshold', line, flags, Q);
        expect(builds.length).toBeGreaterThan(0);
        const firstOutside = flags.findIndex((f) => !f);
        for (const build of builds) {
          expect(build.length).toBeGreaterThan(0);
          expect(build.every((l) => l.quantity === Q)).toBe(true);
          // The floor is what the legs pay on an outcome outside the target: 0 for one YES leg (it wins only on the target).
          const expected = paysAt(line, build, firstOutside);
          if (build.length === 1 && build[0]!.side === 'yes') expect(expected).toBe(0);
          expect(buildFloor(line, build, flags, Q)).toBe(expected);
        }
      }
    }
  });

  it('lists exactly the builds of one or two legs that the shape check accepts, singles YES first, then singles NO, then pairs', () => {
    for (const line of [ABOVE, BELOW]) {
      const tickers = [...new Set(line.flatMap((o) => o.yes))];
      for (const flags of sweptTargets()) {
        const expected: PayoffLeg[][] = [];
        const keep = (legs: PayoffLeg[]): void => {
          if (buildFloor(line, legs, flags, Q) !== null) expected.push(legs);
        };
        for (const m of tickers) keep([yes(m)]);
        for (const m of tickers) keep([no(m)]);
        for (const a of tickers) for (const b of tickers) if (a !== b) keep([yes(a), no(b)]);
        expect(candidateBuilds('threshold', line, flags, Q)).toEqual(expected);
      }
    }
  });

  it('never lists the same legs twice, and answers every narrowing step of a 300-market ladder at once (one held the core for seconds, 2026-11-26)', () => {
    const big = pieces(Array.from({ length: 300 }, (_, i) => strike(`A${i}`, 'greater', String(i), null)));
    const t0 = performance.now();
    const steps = narrowRuns(1, 300, null).map((run) => legsOf(candidateBuilds('threshold', big, inTarget({ ...run, invert: false }, big.length), Q)).map((b) => [...b].sort().join('|')));
    expect([steps.length, steps.every((builds) => builds.length > 0 && new Set(builds).size === builds.length), performance.now() - t0 < 1000]).toEqual([299, true, true]);
  });
});

describe('buildFloor', () => {
  // Outcomes 1 to 3 of the six, as flags (not through resolveTarget, so nothing here runs while the tests are collected).
  const t = [false, true, true, true, false, false];

  it('gives 0 for YES on the target and the paid-everywhere amount for the NO build', () => {
    expect(buildFloor(BRACKET, [yes('B1'), yes('B2'), yes('B3')], t, Q)).toBe(0);
    expect(buildFloor(BRACKET, [no('B0'), no('B4'), no('B5')], t, Q)).toBe(2 * PAY);
  });

  it('gives the floor of a ladder pair, which pays one size everywhere', () => {
    expect(buildFloor(ABOVE, [yes('A20'), no('A40')], target('inside', 2, 3), Q)).toBe(PAY);
  });

  it('rejects a build that misses part of the target', () => {
    expect(buildFloor(BRACKET, [yes('B1'), yes('B2')], t, Q)).toBeNull();
  });

  it('rejects a build that pays on an outcome outside the target, or unevenly', () => {
    expect(buildFloor(BRACKET, [yes('B1'), yes('B2'), yes('B3'), yes('B4')], t, Q)).toBeNull();
    expect(buildFloor(BRACKET, [yes('B1'), yes('B2'), yes('B3'), no('B0')], t, Q)).toBeNull();
    expect(buildFloor(BRACKET, [no('B0'), no('B4')], t, Q)).toBeNull();
  });

  it("rejects legs that are not of the card's size", () => {
    expect(buildFloor(BRACKET, [yes('B1'), yes('B2'), yes('B3')], t, Q * 2)).toBeNull();
    const half = [yes('B1'), yes('B2'), { ...yes('B3'), quantity: Q / 2 }];
    expect(buildFloor(BRACKET, half, t, Q)).toBeNull();
  });

  it('rejects a build that pays an outside outcome less than an earlier one, even when the inside pays right', () => {
    const line: Outcome[] = [
      { range: R('0', '10'), yes: ['M0'] },
      { range: R('10', '20'), yes: ['M1'] },
      { range: R('20', '30'), yes: [] },
    ];
    // Pays 1 unit on outcome 0, 2 on outcome 1 (inside) and 0 on outcome 2: the outside is uneven, though the inside is the first one's plus one.
    expect(buildFloor(line, [yes('M0'), { ...yes('M1'), quantity: Q * 2 }], [false, true, false], Q)).toBeNull();
  });

  it('rejects a build that pays an inside outcome more than the floor plus one size', () => {
    expect(buildFloor(BRACKET, [{ ...yes('B1'), quantity: Q * 2 }, yes('B2'), yes('B3')], t, Q)).toBeNull();
  });

  it('gives no floor for a target of no outcome, even for legs that pay evenly', () => {
    // YES and NO on one market pay one size on every outcome.
    expect(buildFloor(BRACKET, [yes('B1'), no('B1')], [false, false, false, false, false, false], Q)).toBeNull();
  });

  it('rejects the wrong side, no legs, and a target that is empty, full or the wrong length', () => {
    expect(buildFloor(BRACKET, [no('B1'), no('B2'), no('B3')], t, Q)).toBeNull();
    expect(buildFloor(BRACKET, [], t, Q)).toBeNull();
    expect(buildFloor(BRACKET, [yes('B1')], [false, false, false, false, false, false], Q)).toBeNull();
    expect(buildFloor(BRACKET, [yes('B1')], [true, true, true, true, true, true], Q)).toBeNull();
    expect(buildFloor(BRACKET, [yes('B1')], [false, true], Q)).toBeNull();
  });
});

describe('narrowRuns', () => {
  it('drops the less likely end each time, down to one outcome', () => {
    // Run 1..4: the end 4 (.1) is less likely than 1 (.3), then 3 (.2) is less likely than 1, then 2 (.2) than 1.
    const p = [0.05, 0.3, 0.2, 0.2, 0.1, 0.15];
    expect(narrowRuns(1, 4, p)).toEqual([
      { from: 1, to: 3 },
      { from: 1, to: 2 },
      { from: 1, to: 1 },
    ]);
  });

  it('can drop the lower end, and either end in turn', () => {
    const p = [0.05, 0.1, 0.2, 0.3, 0.4, 0.15];
    expect(narrowRuns(1, 4, p)).toEqual([
      { from: 2, to: 4 },
      { from: 3, to: 4 },
      { from: 4, to: 4 },
    ]);
    // Run 0..3, ends 0 (.5) and 3 (.2): the upper end goes, then 2 (.1) against 0, then 1 (.1) against 0: the lower end is never the less likely.
    expect(narrowRuns(0, 3, [0.5, 0.1, 0.1, 0.2])).toEqual([
      { from: 0, to: 2 },
      { from: 0, to: 1 },
      { from: 0, to: 0 },
    ]);
    expect(narrowRuns(0, 3, [0.1, 0.3, 0.3, 0.3])).toEqual([
      { from: 1, to: 3 },
      { from: 1, to: 2 },
      { from: 1, to: 1 },
    ]);
  });

  it('drops the upper end on a tie, and without probabilities', () => {
    expect(narrowRuns(1, 3, [0.1, 0.2, 0.2, 0.2])).toEqual([
      { from: 1, to: 2 },
      { from: 1, to: 1 },
    ]);
    expect(narrowRuns(1, 3, null)).toEqual([
      { from: 1, to: 2 },
      { from: 1, to: 1 },
    ]);
    expect(narrowRuns(1, 3, [0.1, Number.NaN, 0.5, 0.2])).toEqual([
      { from: 1, to: 2 },
      { from: 1, to: 1 },
    ]);
  });

  it('gives none for a run of one outcome', () => {
    expect(narrowRuns(2, 2, [0.1, 0.2, 0.7])).toEqual([]);
  });
});
