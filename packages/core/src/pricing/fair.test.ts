import { describe, expect, it } from 'vitest';
import { CLOSE, NOW, PAYS, expectClose, quote, rng } from './pricing-test-support';
import {
  bookSums,
  fairProbabilities,
  multiplicative,
  power,
  referencePrice,
  shin,
  worstCase,
  type FairInput,
  type FairMarketInput,
} from './fair';
import type { ProofResult } from './types';

// Invented values only. Prices in $0.0001 units; a reference price in half-units is 2 × its price.



/** The strike fields a market carries for the proof's keys; this module never reads their values. */
const STRIKES = { strikeType: 'between', floorStrike: '10', capStrike: '11' } as const;

/** A market whose mid is exactly `price` (a 2¢ spread around it). */
function midAt(ticker: string, price: number, extra: Partial<FairMarketInput> = {}): FairMarketInput {
  return { ticker, ...STRIKES, payout: PAYS, quote: quote(price - 100, price + 100), ...extra };
}


/** A proof of exactly these markets. */
const provenFor = (markets: ReadonlyArray<{ ticker: string; strikeType?: string | null; floorStrike?: string | null; capStrike?: string | null }>, readAt: number = NOW - 10): ProofResult => ({
  kind: 'proven',
  checked: markets.map((m) => m.ticker),
  keys: markets.map((m) => ({ ticker: m.ticker, strikeType: m.strikeType === undefined ? STRIKES.strikeType : m.strikeType, floorStrike: m.floorStrike === undefined ? STRIKES.floorStrike : m.floorStrike, capStrike: m.capStrike === undefined ? STRIKES.capStrike : m.capStrike })),
  readAt,
});

function input(markets: FairMarketInput[], extra: Partial<FairInput> = {}): FairInput {
  return {
    rows: { eventReadAt: NOW - 10, seriesReadAt: NOW - 10, now: NOW },
    proof: provenFor(markets),
    markets,
    method: 'power',
    ...extra,
  };
}

describe('referencePrice', () => {
  // [bid, ask, last trade, expected reference or null]; prices in $0.0001 units, null for an empty side or no trade.
  const rows: Array<[string, number | null, number | null, number | null, number | null]> = [
    ['40¢ / 48¢: 8¢, the mid', 4000, 4800, null, 0.44],
    ['40¢ / 50¢: 10¢ is not wider, the mid', 4000, 5000, null, 0.45],
    ['40¢ / 50.01¢ / 47¢: wider, the last trade', 4000, 5001, 4700, 0.47],
    ['30¢ / 60¢ / 65¢: wider, last outside', 3000, 6000, 6500, null],
    ['30¢ / 60¢ / 30¢: wider, last at the bid', 3000, 6000, 3000, 0.3],
    ['40¢ / 60¢ / 60¢: wider, last at the ask', 4000, 6000, 6000, 0.6],
    ['40¢ / 60¢ / 35¢: wider, last below the bid', 4000, 6000, 3500, null],
    ['40¢ / 40¢: a locked book is not crossed, the mid', 4000, 4000, null, 0.4],
    ['30¢ / 60¢ / none: a missing last trade is not 0', 3000, 6000, null, null],
    ['30¢ / 60¢ / $0: not strictly between $0 and $1', 3000, 6000, 0, null],
    ['30¢ / 60¢ / $1: not strictly between $0 and $1', 3000, 6000, 10000, null],
    ['empty / 5¢: the bid reads as $0', null, 500, null, 0.025],
    ['97¢ / empty: the ask reads as $1', 9700, null, null, 0.985],
    ['empty / empty / none', null, null, null, null],
    ['empty / empty / 50¢: an empty book has none', null, null, 5000, null],
    ['50¢ / 49¢: crossed', 5000, 4900, null, null],
  ];

  it.each(rows)('%s', (_name, bid, ask, last, expected) => {
    const ref = referencePrice(quote(bid, ask, last));
    if (expected === null) expect(ref.kind).toBe('none');
    else {
      expect(ref.kind).toBe('price');
      if (ref.kind === 'price') expect(Math.abs(ref.probability - expected)).toBeLessThanOrEqual(CLOSE);
    }
  });

  it('keeps the mid exact as b + a half-units, and a last trade as 2t', () => {
    expect(referencePrice(quote(4001, 4800))).toEqual({ kind: 'price', source: 'mid', halfUnits: 8801, probability: 8801 / 20000 });
    expect(referencePrice(quote(4000, 5001, 4700))).toEqual({ kind: 'price', source: 'last-trade', halfUnits: 9400, probability: 0.47 });
  });

  it('uses the mid whenever the spread is at most the threshold, whatever the last trade', () => {
    expect(referencePrice(quote(4000, 5000, 9000))).toMatchObject({ source: 'mid', halfUnits: 9000 });
  });

  it('says why there is none', () => {
    expect(referencePrice(quote(3000, 6000, 6500))).toEqual({ kind: 'none', reason: 'last-trade-outside' });
    expect(referencePrice(quote(3000, 6000, null))).toEqual({ kind: 'none', reason: 'no-last-trade' });
    expect(referencePrice(quote(null, null, 5000))).toEqual({ kind: 'none', reason: 'empty-book' });
    expect(referencePrice(quote(5000, 4900))).toEqual({ kind: 'none', reason: 'crossed' });
  });

  it('refuses a last trade at $0 or $1 even where the empty side would let it sit inside the book', () => {
    expect(referencePrice(quote(null, 5000, 0))).toEqual({ kind: 'none', reason: 'last-trade-outside' });
    expect(referencePrice(quote(5000, null, 10000))).toEqual({ kind: 'none', reason: 'last-trade-outside' });
    expect(referencePrice(quote(null, 5000, 1))).toMatchObject({ source: 'last-trade', halfUnits: 2 });
    expect(referencePrice(quote(5000, null, 9999))).toMatchObject({ source: 'last-trade', halfUnits: 19998 });
  });

  it('prices only an active market with a live book', () => {
    expect(referencePrice(quote(4000, 4800, null, { status: 'paused' }))).toEqual({ kind: 'none', reason: 'not-active' });
    expect(referencePrice(quote(4000, 4800, null, { status: 'closed' }))).toEqual({ kind: 'none', reason: 'not-active' });
    expect(referencePrice(quote(4000, 4800, null, { bookLive: false }))).toEqual({ kind: 'none', reason: 'book-not-live' });
  });

  it('refuses a price that is not whole units strictly between $0 and $1', () => {
    for (const [bid, ask] of [
      [0, 4800],
      [4000, 10000],
      [4000.5, 4800],
      [-100, 4800],
    ] as const) {
      expect(referencePrice(quote(bid, ask))).toEqual({ kind: 'none', reason: 'out-of-range' });
    }
    expect(referencePrice(quote(3000, 6000, 4500.5))).toEqual({ kind: 'none', reason: 'out-of-range' });
  });

  it('takes the threshold as a setting, still compared with a strict "wider"', () => {
    expect(referencePrice(quote(4000, 4800, 4700), 500)).toMatchObject({ source: 'last-trade', halfUnits: 9400 });
    expect(referencePrice(quote(4000, 4500, 4700), 500)).toMatchObject({ source: 'mid', halfUnits: 8500 });
    expect(() => referencePrice(quote(4000, 4800), -1)).toThrow(RangeError);
    expect(() => referencePrice(quote(4000, 4800), 10.5)).toThrow(RangeError);
  });
});

describe('the methods', () => {
  // Reference prices in half-units: r = 0.30 is 6000.
  const table = [
    {
      name: '0.30, 0.45, 0.30 (R 1.05)',
      h: [6000, 9000, 6000],
      multiplicative: [0.285714, 0.428571, 0.285714],
      k: 1.047404,
      power: [0.283358, 0.433285, 0.283358],
      z: 0.025027,
      shin: [0.283947, 0.432106, 0.283947],
      worstYes: [0.283358, 0.428571, 0.283358],
    },
    {
      name: '0.05, 0.90, 0.10 (R 1.05): the favourite–longshot effect',
      h: [1000, 18000, 2000],
      multiplicative: [0.047619, 0.857143, 0.095238],
      k: 1.118533,
      power: [0.035055, 0.88883, 0.076114],
      z: 0.027213,
      shin: [0.037425, 0.876633, 0.085942],
      worstYes: [0.035055, 0.857143, 0.076114],
    },
    {
      name: '0.30, 0.40, 0.25 (R 0.95): Shin falls back',
      h: [6000, 8000, 5000],
      multiplicative: [0.315789, 0.421053, 0.263158],
      k: 0.954675,
      power: [0.316826, 0.416962, 0.266212],
      z: null,
      shin: [0.315789, 0.421053, 0.263158],
      worstYes: [0.315789, 0.416962, 0.263158],
    },
  ];

  it.each(table)('$name', (row) => {
    expectClose(multiplicative(row.h)!, row.multiplicative);
    const p = power(row.h)!;
    expect(Math.abs(p.k - row.k)).toBeLessThanOrEqual(CLOSE);
    expectClose(p.probabilities, row.power);
    const s = shin(row.h)!;
    if (row.z === null) expect(s.z).toBeNull();
    else expect(Math.abs(s.z! - row.z)).toBeLessThanOrEqual(CLOSE);
    expectClose(s.probabilities, row.shin);
    const w = worstCase(row.h)!;
    expectClose(w.yes, row.worstYes);
    // NO's worst case is 1 − the highest p_i of the three methods.
    expectClose(
      w.no,
      row.h.map((_, i) => 1 - Math.max(row.multiplicative[i]!, row.power[i]!, row.shin[i]!)),
    );
  });

  it('gives none with fewer than two markets', () => {
    for (const h of [[], [9000]]) {
      expect(multiplicative(h)).toBeNull();
      expect(power(h)).toBeNull();
      expect(shin(h)).toBeNull();
      expect(worstCase(h)).toBeNull();
    }
  });

  it('refuses a reference price outside $0 to $1', () => {
    for (const h of [
      [0, 9000],
      [20000, 9000],
      [6000.5, 9000],
    ]) {
      expect(() => power(h)).toThrow(RangeError);
      expect(() => shin(h)).toThrow(RangeError);
      expect(() => multiplicative(h)).toThrow(RangeError);
    }
  });

  it('tests Shin\'s R ≤ 1 exactly, on half-units', () => {
    // Mids of 30¢, 40¢ and 30¢: Σ(b + a) is exactly 20000, R = 1, and Shin falls back.
    const atOne = shin([6000, 8000, 6000])!;
    expect(atOne.z).toBeNull();
    expectClose(atOne.probabilities, [0.3, 0.4, 0.3]);
    // 20002 half-units (one mid of 30¢ / 30.01¢ on each side): Shin proper, with a z above 0.
    const above = shin([6001, 8000, 6001])!;
    expect(above.z).not.toBeNull();
    expect(above.z!).toBeGreaterThan(0);
    // Exactly 20000, though the float sum of the probabilities is 1.0000000000000002: a float test would not fall back.
    const exact = shin([14287, 54, 1744, 3915])!;
    expect(exact.z).toBeNull();
    expectClose(exact.probabilities, [14287 / 20000, 54 / 20000, 1744 / 20000, 3915 / 20000]);
    // R < 1 equals multiplicative.
    expect(shin([6000, 7000, 5000])!.probabilities).toEqual(multiplicative([6000, 7000, 5000]));
  });

  it('finds k = 1 at R = 1, leaving the reference prices as they are', () => {
    const p = power([6000, 8000, 6000])!;
    expect(Math.abs(p.k - 1)).toBeLessThan(1e-12);
    expectClose(p.probabilities, [0.3, 0.4, 0.3]);
  });

  it('power and Shin find a true root that sums to 1, on random events', () => {
    const next = rng(20261111);
    for (let trial = 0; trial < 300; trial++) {
      const n = 2 + Math.floor(next() * 7);
      const h = Array.from({ length: n }, () => 1 + Math.floor(next() * 19999));
      const total = h.reduce((s, x) => s + x, 0);
      const r = h.map((x) => x / 20000);

      const m = multiplicative(h)!;
      expect(Math.abs(m.reduce((s, x) => s + x, 0) - 1)).toBeLessThan(1e-12);

      const p = power(h)!;
      expect(p.k).toBeGreaterThan(0);
      // The k found is the root: Σr_i^k = 1 before the final division.
      expect(Math.abs(r.reduce((s, x) => s + x ** p.k, 0) - 1)).toBeLessThan(1e-9);
      expect(Math.abs(p.probabilities.reduce((s, x) => s + x, 0) - 1)).toBeLessThan(1e-12);
      if (total > 20000) expect(p.k).toBeGreaterThan(1);
      if (total < 20000) expect(p.k).toBeLessThan(1);

      const s = shin(h)!;
      expect(Math.abs(s.probabilities.reduce((acc, x) => acc + x, 0) - 1)).toBeLessThan(1e-12);
      if (total <= 20000) expect(s.z).toBeNull();
      else {
        const z = s.z!;
        expect(z).toBeGreaterThanOrEqual(0);
        expect(z).toBeLessThan(1);
        const R = total / 20000;
        const raw = r.map((x) => (Math.sqrt(z * z + (4 * (1 - z) * x * x) / R) - z) / (2 * (1 - z)));
        expect(Math.abs(raw.reduce((acc, x) => acc + x, 0) - 1)).toBeLessThan(1e-9);
      }

      // Each method keeps the markets' order, and the worst case is no higher than any method on either side.
      const w = worstCase(h)!;
      for (let i = 0; i < n; i++) {
        const ps = [m[i]!, p.probabilities[i]!, s.probabilities[i]!];
        expect(w.yes[i]).toBe(Math.min(...ps));
        expect(w.no[i]).toBe(1 - Math.max(...ps));
        for (let j = 0; j < n; j++) if (h[i]! < h[j]!) expect(p.probabilities[i]!).toBeLessThan(p.probabilities[j]!);
      }
    }
  });
});

describe('bookSums (the book %)', () => {
  it('sums the best bids and the best asks exactly, not the mids', () => {
    expect(bookSums([quote(4000, 4500), quote(3000, 3200), quote(2500, 2700)])).toEqual({ bids: 9500, asks: 10400 });
  });

  it('hides a sum when any market has that side empty, and only that sum', () => {
    expect(bookSums([quote(4000, 4500), quote(null, 3000)])).toEqual({ bids: null, asks: 7500 });
    expect(bookSums([quote(4000, null), quote(3000, 3500)])).toEqual({ bids: 7000, asks: null });
  });

  it('shows nothing for no markets', () => {
    expect(bookSums([])).toEqual({ bids: null, asks: null });
  });
});

describe('fairProbabilities (the gates)', () => {
  const event = [midAt('KXSYNA-1', 3000), midAt('KXSYNA-2', 4500), midAt('KXSYNA-3', 3000)];

  it('shows the method\'s probabilities on a proven event with every market priced', () => {
    const result = fairProbabilities(input(event));
    expect(result.kind).toBe('value');
    if (result.kind !== 'value') return;
    expect(result.value.method).toBe('power');
    expect(result.value.markets.map((m) => m.ticker)).toEqual(['KXSYNA-1', 'KXSYNA-2', 'KXSYNA-3']);
    expectClose(result.value.markets.map((m) => m.yes), [0.283358, 0.433285, 0.283358]);
    expectClose(result.value.markets.map((m) => m.no), [1 - 0.283358, 1 - 0.433285, 1 - 0.283358]);
    expect(result.value.markets[1]!.reference).toMatchObject({ source: 'mid', halfUnits: 9000 });
    expect(Math.abs(result.value.methods.power.k - 1.047404)).toBeLessThanOrEqual(CLOSE);
  });

  it('gives each method its own numbers, and worst-case a worst case per side', () => {
    const mult = fairProbabilities(input(event, { method: 'multiplicative' }));
    const sh = fairProbabilities(input(event, { method: 'shin' }));
    const worst = fairProbabilities(input(event, { method: 'worst-case' }));
    if (mult.kind !== 'value' || sh.kind !== 'value' || worst.kind !== 'value') throw new Error('expected values');
    expectClose(mult.value.markets.map((m) => m.yes), [0.285714, 0.428571, 0.285714]);
    expectClose(sh.value.markets.map((m) => m.yes), [0.283947, 0.432106, 0.283947]);
    expectClose(worst.value.markets.map((m) => m.yes), [0.283358, 0.428571, 0.283358]);
    expectClose(worst.value.markets.map((m) => m.no), [1 - 0.285714, 1 - 0.433285, 1 - 0.285714]);
  });

  it('withholds them when a market is paused or its book is not live', () => {
    const paused = [...event.slice(0, 2), { ...midAt('KXSYNA-3', 3000), quote: { ...quote(2900, 3100), status: 'paused' } }];
    expect(fairProbabilities(input(paused))).toEqual({ kind: 'withheld', reason: 'price-unusable' });
    const stale = [...event.slice(0, 2), { ...midAt('KXSYNA-3', 3000), quote: { ...quote(2900, 3100), bookLive: false } }];
    expect(fairProbabilities(input(stale))).toEqual({ kind: 'withheld', reason: 'price-unusable' });
  });

  it('withholds them when one market has no reference price: the event shows none', () => {
    const wide = [...event.slice(0, 2), { ...midAt('KXSYNA-3', 3000), quote: quote(3000, 6000, 6500) }];
    expect(fairProbabilities(input(wide))).toEqual({ kind: 'withheld', reason: 'price-unusable' });
  });

  it('withholds them on an event that is not proven', () => {
    expect(fairProbabilities(input(event, { proof: { kind: 'not-proven', reason: 'grid', grid: { kind: 'gap', at: '81' } } }))).toEqual({
      kind: 'withheld',
      reason: 'not-proven',
    });
  });

  it('withholds them when the proof checked other markets than the ones given', () => {
    const withheld = { kind: 'withheld', reason: 'not-proven' };
    expect(fairProbabilities(input(event, { proof: provenFor(event.slice(0, 2)) }))).toEqual(withheld); // a market the proof never saw
    expect(fairProbabilities(input(event.slice(0, 2), { proof: provenFor(event) }))).toEqual(withheld); // a market missing
    expect(fairProbabilities(input(event, { proof: provenFor([...event.slice(0, 2), { ticker: 'KXSYNA-9' }]) }))).toEqual(withheld); // another one
    expect(fairProbabilities(input(event, { proof: provenFor([...event].reverse()) })).kind).toBe('value'); // the same ones, in any order
  });

  it('withholds them when a market has a different strike type or bound than the proof read', () => {
    const proof = provenFor(event);
    const changed = (patch: Partial<FairMarketInput>) => [event[0]!, { ...event[1]!, ...patch }, event[2]!];
    const withheld = { kind: 'withheld', reason: 'not-proven' };
    expect(fairProbabilities(input(changed({ floorStrike: '9' }), { proof }))).toEqual(withheld);
    expect(fairProbabilities(input(changed({ capStrike: '12' }), { proof }))).toEqual(withheld);
    expect(fairProbabilities(input(changed({ strikeType: 'greater' }), { proof }))).toEqual(withheld);
    expect(fairProbabilities(input(event, { proof })).kind).toBe('value');
  });

  it('refuses a proof read more than an hour ago, though the rows look fresh', () => {
    const old = (age: number) => fairProbabilities(input(event, { proof: provenFor(event, NOW - age) }));
    expect(old(100_000)).toEqual({ kind: 'withheld', reason: 'out-of-date' });
    expect(old(3601)).toEqual({ kind: 'withheld', reason: 'out-of-date' });
    expect(old(3600).kind).toBe('value'); // at exactly the limit it isn't old yet
    expect(fairProbabilities(input(event, { proof: provenFor(event, NaN) }))).toEqual({ kind: 'withheld', reason: 'out-of-date' });
  });

  it('withholds them with one market only (n < 2)', () => {
    expect(fairProbabilities(input([midAt('KXSYNA-1', 3000)]))).toEqual({ kind: 'withheld', reason: 'not-proven' });
  });

  it('withholds them when any market fails the $1 test, or the test could not read it', () => {
    const fraction = [...event.slice(0, 2), { ...midAt('KXSYNA-3', 3000), payout: { kind: 'fraction', reason: 'custom-strike' } as const }];
    expect(fairProbabilities(input(fraction))).toEqual({ kind: 'withheld', reason: 'not-one-dollar' });
    const unknown = [...event.slice(0, 2), { ...midAt('KXSYNA-3', 3000), payout: { kind: 'unknown', fields: ['notional_value'] } as const }];
    expect(fairProbabilities(input(unknown))).toEqual({ kind: 'withheld', reason: 'payout-unknown' }); // unknown, not "not $1"
    const both = [unknown[2]!, ...fraction.slice(0, 2), { ...midAt('KXSYNA-4', 3000), payout: { kind: 'fraction', reason: 'notional' } as const }];
    expect(fairProbabilities(input(both))).toEqual({ kind: 'withheld', reason: 'not-one-dollar' }); // a known fraction over an unknown one
  });

  it('needs the event and series rows known and fresh: 3,600 seconds is fine, 3,601 is old', () => {
    const rows = (eventAge: number | null, seriesAge: number | null) => ({
      eventReadAt: eventAge === null ? null : NOW - eventAge,
      seriesReadAt: seriesAge === null ? null : NOW - seriesAge,
      now: NOW,
    });
    expect(fairProbabilities(input(event, { rows: rows(3600, 3600) })).kind).toBe('value');
    expect(fairProbabilities(input(event, { rows: rows(3601, 10) }))).toEqual({ kind: 'withheld', reason: 'out-of-date' });
    expect(fairProbabilities(input(event, { rows: rows(10, 3601) }))).toEqual({ kind: 'withheld', reason: 'out-of-date' });
    expect(fairProbabilities(input(event, { rows: rows(null, 10) }))).toEqual({ kind: 'withheld', reason: 'event-unknown' });
    expect(fairProbabilities(input(event, { rows: rows(10, null) }))).toEqual({ kind: 'withheld', reason: 'series-unknown' });
    expect(fairProbabilities(input(event, { rows: rows(null, null) }))).toEqual({ kind: 'withheld', reason: 'event-unknown' });
  });

  it('applies the spread threshold setting to every market', () => {
    // Spreads of 8¢: the mids at the default 10¢; with a 5¢ threshold, the last trades.
    const markets = [
      { ticker: 'KXSYNB-1', ...STRIKES, payout: PAYS, quote: quote(2600, 3400, 3200) },
      { ticker: 'KXSYNB-2', ...STRIKES, payout: PAYS, quote: quote(4100, 4900, 4800) },
      { ticker: 'KXSYNB-3', ...STRIKES, payout: PAYS, quote: quote(2600, 3400, 3000) },
    ];
    const byDefault = fairProbabilities(input(markets, { method: 'multiplicative' }));
    const narrow = fairProbabilities(input(markets, { method: 'multiplicative', spreadThreshold: 500 }));
    if (byDefault.kind !== 'value' || narrow.kind !== 'value') throw new Error('expected values');
    expect(byDefault.value.markets.map((m) => m.reference.halfUnits)).toEqual([6000, 9000, 6000]);
    expect(narrow.value.markets.map((m) => m.reference.halfUnits)).toEqual([6400, 9600, 6000]);
  });
});
