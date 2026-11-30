import { describe, expect, it } from 'vitest';
import { CLOSE, NOW, PAYS, expectClose, quote, rng } from './pricing-test-support';
import {
  outcomePieces,
  previewOutcomes,
  thresholdDirection,
  thresholdView,
  type Distribution,
  type PreviewMarket,
  type ThresholdInput,
  type ThresholdMarket,
  type ValueRange,
} from './threshold';
import type { PayoutResult, ProofResult } from './types';

// Invented values only. Prices in $0.0001 units.


/** A one-sided market whose mid is `probability` (a 1¢ spread around it). */
function market(strikeType: string, bound: string, probability: number, extra: Partial<ThresholdMarket> = {}): ThresholdMarket {
  const price = Math.round(probability * 10000);
  const above = strikeType === 'greater' || strikeType === 'greater_or_equal';
  return {
    ticker: `KXSYNT-${strikeType === 'greater_or_equal' ? 'GE' : strikeType === 'less_or_equal' ? 'LE' : strikeType === 'greater' ? 'G' : 'L'}${bound}`,
    strikeType,
    floorStrike: above ? bound : null,
    capStrike: above ? null : bound,
    customStrike: null,
    unreadable: [],
    payout: PAYS,
    quote: quote(price - 50, price + 50),
    ...extra,
  };
}

function input(markets: ThresholdMarket[], extra: Partial<ThresholdInput> = {}): ThresholdInput {
  return {
    rows: { eventReadAt: NOW - 10, seriesReadAt: NOW - 10, now: NOW },
    mutuallyExclusive: false,
    skipped: 0,
    markets,
    ...extra,
  };
}

function distribution(i: ThresholdInput): Distribution {
  const view = thresholdView(i);
  if (view === null || view.distribution.kind !== 'value') throw new Error(`expected a distribution, got ${JSON.stringify(view?.distribution)}`);
  return view.distribution.value;
}

/** A range written the usual way: `(100, 110]`, `(-inf, 100)`, `[100, 100]`. */
function show(r: ValueRange): string {
  const lower = r.lower === null ? '(-inf' : `${r.lower.inclusive ? '[' : '('}${r.lower.value}`;
  const upper = r.upper === null ? 'inf)' : `${r.upper.value}${r.upper.inclusive ? ']' : ')'}`;
  return `${lower}, ${upper}`;
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

describe('thresholdDirection', () => {
  const above = ['100', '110', '120', '130'].map((b) => market('greater', b, 0.5));

  it('takes four `greater` markets on an event that is not mutually exclusive (DIRECNET) as "above"', () => {
    expect(thresholdDirection(false, above)).toBe('above');
    expect(thresholdDirection(false, [market('greater', '100', 0.5), market('greater_or_equal', '110', 0.4)])).toBe('above');
  });

  it('takes `less` and `less_or_equal` markets as "below"', () => {
    expect(thresholdDirection(false, [market('less', '100', 0.3), market('less_or_equal', '110', 0.6)])).toBe('below');
  });

  it('refuses a mix of directions, a mutually exclusive event, and a market without numeric bounds', () => {
    expect(thresholdDirection(false, [market('greater', '100', 0.5), market('less', '90', 0.3)])).toBeNull();
    expect(thresholdDirection(true, above)).toBeNull();
    expect(thresholdDirection(false, [...above, { ...market('greater', '140', 0.1), capStrike: '150' }])).toBeNull(); // a bound that contradicts the type
    expect(thresholdDirection(false, [...above, { ...market('greater', '140', 0.1), floorStrike: null }])).toBeNull(); // a missing bound
    expect(thresholdDirection(false, [...above, { ...market('greater', '140', 0.1), strikeType: 'between', capStrike: '150' }])).toBeNull();
    expect(thresholdDirection(false, [...above, { ...market('greater', '140', 0.1), strikeType: null }])).toBeNull();
    expect(thresholdDirection(false, [...above, { ...market('greater', '140', 0.1), unreadable: ['strike_type'] }])).toBeNull(); // the type itself is unknown
    expect(thresholdDirection(false, [])).toBeNull();
  });

  it('still takes the event as a threshold event when some bounds are unreadable: kept text or a mark', () => {
    expect(thresholdDirection(false, [...above, market('greater', 'abc', 0.2)])).toBe('above');
    expect(thresholdDirection(false, [...above, { ...market('greater', '140', 0.1), unreadable: ['floor_strike'] }])).toBe('above');
    expect(thresholdDirection(false, [...above, { ...market('greater', '140', 0.1), unreadable: ['cap_strike'] }])).toBe('above');
    expect(thresholdDirection(false, [...above, { ...market('greater', '140', 0.1), capStrike: 'xyz' }])).toBe('above'); // the other bound is unreadable text
    expect(thresholdDirection(false, [market('less', 'abc', 0.3), market('less', '110', 0.6)])).toBe('below');
    // A readable bound on the wrong side still contradicts the type, marked or not.
    expect(thresholdDirection(false, [...above, { ...market('greater', '140', 0.1), capStrike: '150', unreadable: ['floor_strike'] }])).toBeNull();
    // Unreadable bounds in a mix of directions are still not one direction.
    expect(thresholdDirection(false, [market('greater', 'abc', 0.5), market('less', '90', 0.3)])).toBeNull();
  });

  describe('every market must measure the same thing', () => {
    const withCustom = (customStrike: string | null, extra: Partial<ThresholdMarket> = {}) => ({ ...market('greater', '100', 0.5), customStrike, ...extra });

    it('takes markets with the same custom_strike object as a ladder, whatever the key order', () => {
      const a = withCustom('{"football_player":"p1","stat":"yards"}');
      const b = { ...withCustom('{"stat":"yards","football_player":"p1"}'), floorStrike: '200' };
      expect(thresholdDirection(false, [a, b])).toBe('above');
    });

    it('takes the same custom_strike as a ladder whatever the key order inside a nested object, or inside an object in a list', () => {
      const a = withCustom('{"player":{"id":"p1","team":{"city":"X","name":"Y"}},"stats":[{"k":1,"j":2}]}');
      const b = { ...withCustom('{"stats":[{"j":2,"k":1}],"player":{"team":{"name":"Y","city":"X"},"id":"p1"}}'), floorStrike: '200' };
      expect(thresholdDirection(false, [a, b])).toBe('above');
      // The same nesting with one value changed is still another measure.
      const c = { ...withCustom('{"stats":[{"j":2,"k":1}],"player":{"team":{"name":"Z","city":"X"},"id":"p1"}}'), floorStrike: '200' };
      expect(thresholdDirection(false, [a, c])).toBeNull();
    });

    it('refuses markets for different players (different IDs in custom_strike)', () => {
      const a = withCustom('{"football_player":"p1"}');
      const b = { ...withCustom('{"football_player":"p2"}'), floorStrike: '200' };
      expect(thresholdDirection(false, [a, b])).toBeNull();
    });

    it('refuses one market with no custom_strike beside one with an object', () => {
      const a = withCustom(null);
      const b = { ...withCustom('{"football_player":"p1"}'), floorStrike: '200' };
      expect(thresholdDirection(false, [a, b])).toBeNull();
      expect(thresholdDirection(false, [b, a])).toBeNull();
    });

    it('refuses a custom_strike that is not a JSON object, or that the hub marked unreadable', () => {
      for (const text of ['{"football_pl', '[1,2]', '"text"', '7']) {
        expect(thresholdDirection(false, [withCustom(text), withCustom(text, { floorStrike: '200' })])).toBeNull();
      }
      const marked = withCustom(null, { unreadable: ['custom_strike'] });
      expect(thresholdDirection(false, [withCustom(null), marked])).toBeNull();
      expect(thresholdDirection(false, [marked])).toBeNull();
    });
  });

  it('gives no ladder for an event that is not a threshold event', () => {
    expect(thresholdView(input(above, { mutuallyExclusive: true }))).toBeNull();
  });
});

describe('thresholdView: the ladder and the distribution', () => {
  // The example: "above" strikes 100, 110, 120, 130 at 0.80, 0.55, 0.60, 0.20.
  const example = [market('greater', '100', 0.8), market('greater', '110', 0.55), market('greater', '120', 0.6), market('greater', '130', 0.2)];

  it('orders the ladder by bound, each row its reference price with no margin removed', () => {
    const view = thresholdView(input([...example].reverse()))!;
    expect(view.direction).toBe('above');
    if (view.ladder.kind !== 'value') throw new Error('expected a ladder');
    expect(view.ladder.value.map((r) => r.bound)).toEqual(['100', '110', '120', '130']);
    expect(view.ladder.value.map((r) => r.strikeType)).toEqual(['greater', 'greater', 'greater', 'greater']);
    expect(view.ladder.value.map((r) => (r.reference.kind === 'price' ? r.reference.probability : null))).toEqual([0.8, 0.55, 0.6, 0.2]);
  });

  it('works the example: raw differences, the flag on 110–120, and the fitted bins', () => {
    const d = distribution(input(example));
    expectClose(d.bins.map((b) => b.raw), [0.2, 0.25, -0.05, 0.4, 0.2]);
    expect(d.flags).toHaveLength(1);
    expect(d.flags[0]).toMatchObject({ kind: 'out-of-order', tickers: ['KXSYNT-G110', 'KXSYNT-G120'] });
    expect(d.flags[0]!.kind === 'out-of-order' && Math.abs(d.flags[0]!.rawDifference - -0.05)).toBeLessThanOrEqual(CLOSE);
    // The fit pools 0.55 and 0.60 into 0.575; the bins next to the flagged pair move too (0.25 to 0.225, 0.40 to 0.375).
    expectClose(d.bins.map((b) => b.probability), [0.2, 0.225, 0, 0.375, 0.2]);
    expectClose(d.fitted, [0.8, 0.575, 0.575, 0.2]);
    expect(d.pooled).toHaveLength(1);
    expect(d.pooled[0]!.tickers).toEqual(['KXSYNT-G110', 'KXSYNT-G120']);
    expect(Math.abs(d.pooled[0]!.probability - 0.575)).toBeLessThanOrEqual(CLOSE);
    expect(d.adjusted).toBe(true);
    expect(d.bins.map((b) => show(b.range))).toEqual(['(-inf, 100]', '(100, 110]', '(110, 120]', '(120, 130]', '(130, inf)']);
  });

  it('leaves prices in order as priced, not labelled as adjusted', () => {
    const d = distribution(input([market('greater', '100', 0.8), market('greater', '110', 0.6), market('greater', '120', 0.6)]));
    expect(d.adjusted).toBe(false);
    expect(d.flags).toEqual([]);
    expect(d.pooled).toEqual([]);
    expectClose(d.bins.map((b) => b.probability), [0.2, 0.2, 0, 0.6]);
    expect(d.bins.map((b) => b.probability)).toEqual(d.bins.map((b) => b.raw));
  });

  it('gives no distribution when a strike has no reference price, and shows none in its row', () => {
    for (const unpriced of [
      { quote: quote(3000, 6000, null) }, // wider than 10¢, no last trade
      { quote: quote(5450, 5550, null, { status: 'paused' }) },
      { quote: quote(5450, 5550, null, { bookLive: false }) },
    ]) {
      const markets = [example[0]!, { ...example[1]!, ...unpriced }, example[2]!, example[3]!];
      const view = thresholdView(input(markets))!;
      expect(view.distribution).toEqual({ kind: 'withheld', reason: 'price-unusable' });
      if (view.ladder.kind !== 'value') throw new Error('expected a ladder');
      expect(view.ladder.value.map((r) => r.reference.kind)).toEqual(['price', 'none', 'price', 'price']);
    }
  });

  it('mirrors an "above" ladder for "below", with `less` before `less_or_equal` at an equal bound', () => {
    // The example mirrored: "below" 100…130 at 0.20, 0.45, 0.40, 0.80.
    const below = [market('less', '100', 0.2), market('less', '110', 0.45), market('less', '120', 0.4), market('less', '130', 0.8)];
    const d = distribution(input(below));
    expect(d.direction).toBe('below');
    expectClose(d.bins.map((b) => b.raw), [0.2, 0.25, -0.05, 0.4, 0.2]);
    expectClose(d.bins.map((b) => b.probability), [0.2, 0.225, 0, 0.375, 0.2]);
    expectClose(d.fitted, [0.2, 0.425, 0.425, 0.8]);
    expect(d.flags).toMatchObject([{ kind: 'out-of-order', tickers: ['KXSYNT-L110', 'KXSYNT-L120'] }]);
    expect(d.bins.map((b) => show(b.range))).toEqual(['(-inf, 100)', '[100, 110)', '[110, 120)', '[120, 130)', '[130, inf)']);

    const equal = [market('less_or_equal', '100', 0.35), market('less', '110', 0.8), market('less', '100', 0.3)];
    for (const order of permutations(equal)) {
      const e = distribution(input(order));
      expect(e.bins.map((b) => show(b.range))).toEqual(['(-inf, 100)', '[100, 100]', '(100, 110)', '[110, inf)']);
      expectClose(e.bins.map((b) => b.probability), [0.3, 0.05, 0.45, 0.2]);
    }
  });

  it('builds a mixed ladder\'s bins from the nested ranges, whatever order the markets arrive in', () => {
    const mixed = [market('greater_or_equal', '100', 0.75), market('greater', '100', 0.7), market('greater', '110', 0.5)];
    for (const order of permutations(mixed)) {
      const d = distribution(input(order));
      // 0.25 below 100, 0.05 at the point 100, 0.20 on (100, 110] and 0.50 above 110.
      expect(d.bins.map((b) => show(b.range))).toEqual(['(-inf, 100)', '[100, 100]', '(100, 110]', '(110, inf)']);
      expectClose(d.bins.map((b) => b.probability), [0.25, 0.05, 0.2, 0.5]);
      expect(d.bins.map((b) => b.empty)).toEqual([false, false, false, false]);
      expect(d.flags).toEqual([]);
    }
  });

  it('gives each mix of `greater` and `greater_or_equal` the expected bin ends', () => {
    const ends = (a: string, b: string) => distribution(input([market(a, '100', 0.6), market(b, '110', 0.4)])).bins.map((x) => show(x.range))[1];
    expect(ends('greater', 'greater')).toBe('(100, 110]');
    expect(ends('greater_or_equal', 'greater_or_equal')).toBe('[100, 110)');
    expect(ends('greater', 'greater_or_equal')).toBe('(100, 110)');
    expect(ends('greater_or_equal', 'greater')).toBe('[100, 110]');
  });

  it('flags duplicates (same bound, same type): the bin between them is empty and gets nothing', () => {
    const dup = [
      { ...market('greater', '100', 0.6), ticker: 'KXSYNT-A' },
      { ...market('greater', '100', 0.5), ticker: 'KXSYNT-B' },
      market('greater', '110', 0.3),
    ];
    for (const order of permutations(dup)) {
      const d = distribution(input(order));
      expect(d.flags).toEqual([{ kind: 'duplicate', tickers: ['KXSYNT-A', 'KXSYNT-B'] }]);
      expect(d.bins[1]!.empty).toBe(true);
      expect(d.bins[1]!.probability).toBe(0);
      expectClose(d.fitted, [0.55, 0.55, 0.3]);
      expect(d.adjusted).toBe(true);
      expect(Math.abs(d.bins.reduce((s, b) => s + b.probability, 0) - 1)).toBeLessThan(1e-12);
    }
  });

  it('pools a run of duplicates before fitting, so a neighbour is pooled only if the run itself violates', () => {
    // Duplicates at 110 priced 0.85 and 0.40 (mean 0.625) below 0.75 at 100: in order as a pair, so 100 keeps its price.
    const markets = [
      market('greater', '100', 0.75),
      { ...market('greater', '110', 0.85), ticker: 'KXSYNT-A110' },
      { ...market('greater', '110', 0.4), ticker: 'KXSYNT-B110' },
    ];
    expectClose(distribution(input(markets)).fitted, [0.75, 0.625, 0.625]);
  });

  it('lists a pooled block only where the fit moved a price: duplicates priced alike are not pooled', () => {
    const alike = [
      { ...market('greater', '100', 0.6), ticker: 'KXSYNT-A' },
      { ...market('greater', '100', 0.6), ticker: 'KXSYNT-B' },
      market('greater', '110', 0.3),
    ];
    const d = distribution(input(alike));
    expect(d.flags).toEqual([{ kind: 'duplicate', tickers: ['KXSYNT-A', 'KXSYNT-B'] }]);
    expect(d.adjusted).toBe(false);
    expect(d.pooled).toEqual([]);
    // Priced apart, the same duplicates are one block with a changed member.
    const apart = distribution(input([{ ...alike[0]!, quote: quote(5950, 6050) }, { ...alike[1]!, quote: quote(4950, 5050) }, alike[2]!]));
    expect(apart.pooled.map((b) => b.tickers)).toEqual([['KXSYNT-A', 'KXSYNT-B']]);
  });

  it('holds back the ladder and the distribution when any market fails the $1 test', () => {
    for (const payout of [{ kind: 'fraction', reason: 'custom-strike' }, { kind: 'unknown', fields: ['custom_strike'] }] as PayoutResult[]) {
      const view = thresholdView(input([...example.slice(0, 3), { ...example[3]!, payout }]))!;
      const reason = payout.kind === 'fraction' ? 'not-one-dollar' : 'payout-unknown'; // a payout that couldn't be read is unknown
      expect(view.ladder).toEqual({ kind: 'withheld', reason });
      expect(view.distribution).toEqual({ kind: 'withheld', reason });
    }
  });

  it('holds them back, labelled, when the event read skipped a market', () => {
    // A count that isn't a number fails safe too: it is not 0.
    for (const skipped of [1, 7, NaN]) {
      const view = thresholdView(input(example, { skipped }))!;
      expect(view.ladder).toEqual({ kind: 'withheld', reason: 'skipped-markets' });
      expect(view.distribution).toEqual({ kind: 'withheld', reason: 'skipped-markets' });
    }
  });

  it('says there is no fresh event read, not that markets were skipped, when there is no read to say', () => {
    const view = thresholdView(input(example, { skipped: null }))!;
    expect(view.ladder).toEqual({ kind: 'withheld', reason: 'no-fresh-event-read' });
    expect(view.distribution).toEqual({ kind: 'withheld', reason: 'no-fresh-event-read' });
  });

  it('keeps the direction and holds back the ladder and distribution when some bounds are unreadable', () => {
    const unreadable = [
      { ...example[2]!, floorStrike: 'abc' }, // text that isn't a number, kept
      { ...example[2]!, unreadable: ['floor_strike'] }, // a mark from a live message
    ];
    for (const bad of unreadable) {
      const view = thresholdView(input([example[0]!, example[1]!, bad, example[3]!]));
      expect(view).not.toBeNull(); // null is "not a threshold event"; this is one
      expect(view!.direction).toBe('above');
      expect(view!.ladder).toEqual({ kind: 'withheld', reason: 'bounds-unknown' });
      expect(view!.distribution).toEqual({ kind: 'withheld', reason: 'bounds-unknown' });
    }
    const below = thresholdView(input([market('less', '100', 0.3), { ...market('less', '110', 0.5), capStrike: 'abc' }]));
    expect(below).toMatchObject({ direction: 'below', ladder: { kind: 'withheld', reason: 'bounds-unknown' } });
  });

  it('applies the spread threshold setting to every strike\'s reference price', () => {
    // 8¢ spreads and a last trade: the mid at the default 10¢; with a 5¢ threshold, the last trade.
    const wide = (bound: string, mid: number, last: number) =>
      market('greater', bound, mid, { quote: quote(Math.round(mid * 10000) - 400, Math.round(mid * 10000) + 400, last) });
    const markets = [wide('100', 0.8, 7800), wide('110', 0.5, 5200)];
    const refs = (i: ThresholdInput) => {
      const view = thresholdView(i)!;
      if (view.ladder.kind !== 'value') throw new Error('expected a ladder');
      return view.ladder.value.map((r) => (r.reference.kind === 'price' ? [r.reference.source, r.reference.halfUnits] : null));
    };
    expect(refs(input(markets))).toEqual([['mid', 16000], ['mid', 10000]]);
    expect(refs(input(markets, { spreadThreshold: 500 }))).toEqual([['last-trade', 15600], ['last-trade', 10400]]);
    expectClose(distribution(input(markets, { spreadThreshold: 500 })).bins.map((b) => b.probability), [0.22, 0.26, 0.52]);
  });

  it('needs the event and series rows known and fresh', () => {
    const old = thresholdView(input(example, { rows: { eventReadAt: NOW - 3601, seriesReadAt: NOW, now: NOW } }))!;
    expect(old.ladder).toEqual({ kind: 'withheld', reason: 'out-of-date' });
    const fresh = thresholdView(input(example, { rows: { eventReadAt: NOW - 3600, seriesReadAt: NOW - 3600, now: NOW } }))!;
    expect(fresh.ladder.kind).toBe('value');
    const unknown = thresholdView(input(example, { rows: { eventReadAt: NOW, seriesReadAt: null, now: NOW } }))!;
    expect(unknown.distribution).toEqual({ kind: 'withheld', reason: 'series-unknown' });
    const noEvent = thresholdView(input(example, { rows: { eventReadAt: null, seriesReadAt: NOW, now: NOW } }))!;
    expect(noEvent.distribution).toEqual({ kind: 'withheld', reason: 'event-unknown' });
  });

  it('fits the least-squares monotone curve on random ladders, independent of the order the markets arrive in', () => {
    const next = rng(20261111);
    const bounds = ['90', '100', '100.5', '110', '125', '140', '160'];
    for (let trial = 0; trial < 400; trial++) {
      const direction = next() < 0.5 ? 'above' : 'below';
      const n = 1 + Math.floor(next() * 7);
      // Distinct bounds (no duplicates), each with either type of its direction, at random whole-cent mids.
      const chosen = [...bounds].sort(() => next() - 0.5).slice(0, n);
      const markets = chosen.map((b) => {
        const inclusive = next() < 0.5;
        const type = direction === 'above' ? (inclusive ? 'greater_or_equal' : 'greater') : inclusive ? 'less_or_equal' : 'less';
        return market(type, b, (1 + Math.floor(next() * 98)) / 100);
      });
      const d = distribution(input(markets));
      const shuffled = distribution(input([...markets].sort(() => next() - 0.5)));
      expect(shuffled).toEqual(d);

      // The part under each cut, in ladder order: 1 − q for "above", q for "below". The fit must not let it fall.
      const view = thresholdView(input(markets))!;
      if (view.ladder.kind !== 'value') throw new Error('expected a ladder');
      const q = view.ladder.value.map((r) => (r.reference.kind === 'price' ? r.reference.probability : NaN));
      const under = q.map((x) => (direction === 'above' ? 1 - x : x));
      const fitUnder = d.fitted.map((x) => (direction === 'above' ? 1 - x : x));
      for (let i = 0; i + 1 < n; i++) expect(fitUnder[i]!).toBeLessThanOrEqual(fitUnder[i + 1]! + 1e-12);

      // Least squares: the isotonic fit's min–max formula, x_i = max over j ≤ i of min over k ≥ i of mean(u_j … u_k).
      const mean = (j: number, k: number) => under.slice(j, k + 1).reduce((s, x) => s + x, 0) / (k - j + 1);
      for (let i = 0; i < n; i++) {
        let best = -Infinity;
        for (let j = 0; j <= i; j++) {
          let low = Infinity;
          for (let k = i; k < n; k++) low = Math.min(low, mean(j, k));
          best = Math.max(best, low);
        }
        expect(Math.abs(fitUnder[i]! - best)).toBeLessThan(1e-9);
      }

      // Bins are never negative after the fit and sum to 1; flags sit exactly on the raw adjacent violations.
      for (const b of d.bins) expect(b.probability).toBeGreaterThanOrEqual(-1e-12);
      expect(Math.abs(d.bins.reduce((s, b) => s + b.probability, 0) - 1)).toBeLessThan(1e-12);
      const violations = under.flatMap((u, i) => (i + 1 < n && u > under[i + 1]! ? [i] : []));
      expect(d.flags.map((f) => f.kind)).toEqual(violations.map(() => 'out-of-order'));
      d.flags.forEach((f, idx) => {
        const i = violations[idx]!;
        if (f.kind === 'out-of-order') expect(Math.abs(f.rawDifference - (under[i + 1]! - under[i]!))).toBeLessThan(1e-12);
      });
      expect(d.adjusted).toBe(violations.length > 0);
    }
  });
});

describe('outcomePieces and previewOutcomes', () => {
  const g100 = { ticker: 'KXSYNT-G100', strikeType: 'greater', floorStrike: '100', capStrike: null, customStrike: null, unreadable: [] };
  const ge110 = { ticker: 'KXSYNT-GE110', strikeType: 'greater_or_equal', floorStrike: '110', capStrike: null, customStrike: null, unreadable: [] };

  it('cuts `greater` 100 and `greater_or_equal` 110 into three outcomes', () => {
    const pieces = outcomePieces([ge110, g100])!;
    expect(pieces.map((p) => show(p.range))).toEqual(['(-inf, 100]', '(100, 110)', '[110, inf)']);
    expect(pieces.map((p) => p.yes)).toEqual([[], ['KXSYNT-G100'], ['KXSYNT-G100', 'KXSYNT-GE110']]);
  });

  it('merges neighbouring pieces held by the same markets, bounds compared exactly', () => {
    const between = { ticker: 'KXSYNT-B', strikeType: 'between', floorStrike: '1', capStrike: '2.0', customStrike: null, unreadable: [] };
    const above = { ticker: 'KXSYNT-G', strikeType: 'greater', floorStrike: '1.5', capStrike: null, customStrike: null, unreadable: [] };
    const below = { ticker: 'KXSYNT-L', strikeType: 'less_or_equal', floorStrike: null, capStrike: '2', customStrike: null, unreadable: [] };
    const pieces = outcomePieces([between, above, below])!;
    expect(pieces.map((p) => `${show(p.range)} ${p.yes.join('+')}`)).toEqual([
      '(-inf, 1) KXSYNT-L',
      '[1, 1.5] KXSYNT-B+KXSYNT-L',
      '(1.5, 2.0] KXSYNT-B+KXSYNT-G+KXSYNT-L',
      '(2.0, inf) KXSYNT-G',
    ]);
  });

  it('gives none when a market has no numeric bounds', () => {
    expect(outcomePieces([g100, { ...ge110, floorStrike: 'abc' }])).toBeNull();
  });

  const pays = (m: { ticker: string; strikeType: string; floorStrike: string | null; capStrike: string | null; customStrike: string | null; unreadable: string[] }): PreviewMarket => ({ ...m, payout: PAYS });

  it('adds a threshold event\'s legs when every market in the preview passes the $1 test', () => {
    const result = previewOutcomes({ proof: { kind: 'not-proven', reason: 'not-mutually-exclusive' }, mutuallyExclusive: false, markets: [pays(g100), pays(ge110)], eventMarkets: [g100, ge110] });
    if (result.kind !== 'value') throw new Error('expected outcomes');
    expect(result.value.map((o) => show(o.range))).toEqual(['(-inf, 100]', '(100, 110)', '[110, inf)']);

    const fraction = previewOutcomes({
      proof: { kind: 'not-proven', reason: 'not-mutually-exclusive' },
      mutuallyExclusive: false,
      markets: [pays(g100), { ...pays(ge110), payout: { kind: 'fraction', reason: 'custom-strike' } }],
      eventMarkets: [g100, ge110],
    });
    expect(fraction).toEqual({ kind: 'withheld', reason: 'not-one-dollar' });
  });

  it('gives a proven bracket event its markets as the outcomes, ordered along the line', () => {
    // Example E1, in a scrambled order.
    const e1 = [
      { ticker: 'KXSYNE-T76', strikeType: 'greater', floorStrike: '76', capStrike: null, customStrike: null, unreadable: [] },
      { ticker: 'KXSYNE-B73', strikeType: 'between', floorStrike: '73', capStrike: '74', customStrike: null, unreadable: [] },
      { ticker: 'KXSYNE-T71', strikeType: 'less', floorStrike: null, capStrike: '71', customStrike: null, unreadable: [] },
      { ticker: 'KXSYNE-B75', strikeType: 'between', floorStrike: '75', capStrike: '76', customStrike: null, unreadable: [] },
      { ticker: 'KXSYNE-B71', strikeType: 'between', floorStrike: '71', capStrike: '72', customStrike: null, unreadable: [] },
    ].map(pays);
    const keys = (ms: readonly PreviewMarket[]) => ms.map((m) => ({ ticker: m.ticker, strikeType: m.strikeType, floorStrike: m.floorStrike, capStrike: m.capStrike }));
    const proven = { kind: 'proven', checked: e1.map((m) => m.ticker), keys: keys(e1), readAt: NOW - 10 } satisfies ProofResult;
    const result = previewOutcomes({ proof: proven, mutuallyExclusive: true, markets: e1, eventMarkets: e1 });
    if (result.kind !== 'value') throw new Error('expected outcomes');
    expect(result.value.map((o) => o.yes)).toEqual([['KXSYNE-T71'], ['KXSYNE-B71'], ['KXSYNE-B73'], ['KXSYNE-B75'], ['KXSYNE-T76']]);
    expect(result.value.map((o) => show(o.range))).toEqual(['(-inf, 71)', '[71, 72]', '[73, 74]', '[75, 76]', '(76, inf)']);
    // A proof holds only for the markets it checked: a subset, or other markets, are not proven.
    const withheld = { kind: 'withheld', reason: 'not-proven' };
    expect(previewOutcomes({ proof: proven, mutuallyExclusive: true, markets: e1.slice(0, 4), eventMarkets: e1 })).toEqual(withheld);
    const other = { ...proven, keys: [...proven.keys.slice(0, 4), { ...proven.keys[4]!, ticker: 'KXSYNE-OTHER' }] };
    expect(previewOutcomes({ proof: other, mutuallyExclusive: true, markets: e1, eventMarkets: e1 })).toEqual(withheld);
    // A strike changed after the proof voids it.
    const moved = e1.map((m) => (m.ticker === 'KXSYNE-B73' ? { ...m, floorStrike: '72.5' } : m));
    expect(previewOutcomes({ proof: proven, mutuallyExclusive: true, markets: moved, eventMarkets: moved })).toEqual(withheld);
  });

  it('gives nothing for a proven event whose market has no numeric bounds (the inputs disagree with the proof)', () => {
    const markets = [pays(g100), pays({ ...ge110, floorStrike: 'abc' })];
    const proof: ProofResult = {
      kind: 'proven',
      checked: markets.map((m) => m.ticker),
      keys: markets.map((m) => ({ ticker: m.ticker, strikeType: m.strikeType, floorStrike: m.floorStrike, capStrike: m.capStrike })),
      readAt: NOW - 10,
    };
    expect(previewOutcomes({ proof, mutuallyExclusive: true, markets, eventMarkets: markets })).toEqual({ kind: 'withheld', reason: 'not-proven' });
  });

  it('says a payout that could not be read is unknown, not "not $1"', () => {
    const unknown = { ...pays(g100), payout: { kind: 'unknown', fields: ['notional_value'] } } as const;
    expect(previewOutcomes({ proof: { kind: 'not-proven', reason: 'grid' }, mutuallyExclusive: false, markets: [unknown, pays(ge110)], eventMarkets: [g100, ge110] })).toEqual({
      kind: 'withheld',
      reason: 'payout-unknown',
    });
  });

  it('gives no legs on an event that is neither proven nor a threshold event', () => {
    const mixed = [pays(g100), pays({ ticker: 'KXSYNT-L90', strikeType: 'less', floorStrike: null, capStrike: '90', customStrike: null, unreadable: [] })];
    expect(previewOutcomes({ proof: { kind: 'not-proven', reason: 'grid' }, mutuallyExclusive: false, markets: mixed, eventMarkets: mixed })).toEqual({
      kind: 'withheld',
      reason: 'not-proven',
    });
    expect(previewOutcomes({ proof: { kind: 'not-proven', reason: 'grid' }, mutuallyExclusive: true, markets: [pays(g100), pays(ge110)], eventMarkets: [g100, ge110] })).toEqual({
      kind: 'withheld',
      reason: 'not-proven',
    });
  });

  it('judges the direction from the event\'s markets, not the preview\'s own', () => {
    const l90 = { ticker: 'KXSYNT-L90', strikeType: 'less', floorStrike: null, capStrike: '90', customStrike: null, unreadable: [] };
    const notProven: ProofResult = { kind: 'not-proven', reason: 'grid' };
    // Two `greater` markets picked from an event that also has a `less` one: the event isn't a threshold event, so no legs.
    expect(previewOutcomes({ proof: notProven, mutuallyExclusive: false, markets: [pays(g100), pays(ge110)], eventMarkets: [g100, ge110, l90] })).toEqual({
      kind: 'withheld',
      reason: 'not-proven',
    });
    // The same picks from an event of `greater` markets only: legs, though the preview holds just two of three.
    const g120 = { ...g100, ticker: 'KXSYNT-G120', floorStrike: '120' };
    const picked = previewOutcomes({ proof: notProven, mutuallyExclusive: false, markets: [pays(g100), pays(ge110)], eventMarkets: [g100, ge110, g120] });
    expect(picked.kind).toBe('value');
    // No event markets given: nothing is judged a threshold event.
    expect(previewOutcomes({ proof: notProven, mutuallyExclusive: false, markets: [pays(g100), pays(ge110)], eventMarkets: [] })).toEqual({
      kind: 'withheld',
      reason: 'not-proven',
    });
  });

  it('gives no legs on a bracket event whose proof failed, though its markets have numeric bounds', () => {
    const b1 = { ticker: 'KXSYNT-B1', strikeType: 'between', floorStrike: '1', capStrike: '2', customStrike: null, unreadable: [] };
    const b2 = { ticker: 'KXSYNT-B2', strikeType: 'between', floorStrike: '3', capStrike: '4', customStrike: null, unreadable: [] };
    for (const mutuallyExclusive of [true, false]) {
      expect(previewOutcomes({ proof: { kind: 'not-proven', reason: 'grid' }, mutuallyExclusive, markets: [pays(b1), pays(b2)], eventMarkets: [b1, b2] })).toEqual({
        kind: 'withheld',
        reason: 'not-proven',
      });
    }
  });

  it('withholds a YES-A + NO-B preview on two players\' markets, which are not one ladder', () => {
    const a = { ...g100, customStrike: '{"football_player":"p1"}' };
    const b = { ...ge110, customStrike: '{"football_player":"p2"}' };
    const notProven: ProofResult = { kind: 'not-proven', reason: 'grid' };
    expect(previewOutcomes({ proof: notProven, mutuallyExclusive: false, markets: [pays(a), pays(b)], eventMarkets: [a, b] })).toEqual({ kind: 'withheld', reason: 'not-proven' });
    // The same two markets for one player are a ladder.
    const same = { ...b, customStrike: a.customStrike };
    expect(previewOutcomes({ proof: notProven, mutuallyExclusive: false, markets: [pays(a), pays(same)], eventMarkets: [a, same] }).kind).toBe('value');
  });

  it('says a preview market\'s unreadable bound is unknown, on a threshold event', () => {
    const bad = { ...ge110, floorStrike: 'abc' };
    const result = previewOutcomes({ proof: { kind: 'not-proven', reason: 'grid' }, mutuallyExclusive: false, markets: [pays(g100), pays(bad)], eventMarkets: [g100, bad] });
    expect(result).toEqual({ kind: 'withheld', reason: 'bounds-unknown' });
  });
});
