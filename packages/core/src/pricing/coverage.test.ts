import { describe, expect, it } from 'vitest';
import { NOW, PAYS, rng } from './pricing-test-support';
import { compareExact, parseExactDecimal, type ExactDecimal } from '../kalshi/decimal';
import { strikeBounds } from './bounds';
import {
  checkGrid,
  checkPastResults,
  proveCoverage,
  type MarketBounds,
  type ProofEventRead,
  type ProofInput,
  type ProofMarket,
  type StrikeFields,
} from './coverage';
import type { PastResults, SettledMarket } from './reads';
import { parseResolutions, type Resolutions } from './resolutions';
import type { EventWithMarkets, Market } from '../kalshi/types';
import { proofCovers, type PayoutResult, type Read } from './types';

// The fresh event read as `eventWithMarkets` gives it is the proof's input once the hub's unreadable marks are added to each
// market (the marks are required, so forgetting them is a type error); a catalog market, which has no `isProvisional`, is
// not (both checked by the typecheck).
const _eventReadFits = (r: Read<EventWithMarkets>): Read<ProofEventRead> => ({ ...r, value: { ...r.value, markets: r.value.markets.map((m) => ({ ...m, unreadable: [] as string[] })) } });
// @ts-expect-error the marks are required
const _marksRequired = (r: Read<EventWithMarkets>): Read<ProofEventRead> => r;
void _marksRequired;
// @ts-expect-error a catalog `Market` isn't a fresh-read market
const _catalogDoesNotFit = (m: Market): ProofMarket => m;
void _eventReadFits;
void _catalogDoesNotFit;

/** A market's bounds with its ticker, as the proof builds them. */
const boundsOf = (m: Omit<StrikeFields, 'unreadable'>): MarketBounds | null => {
  const r = strikeBounds({ unreadable: [], ...m });
  return r === null ? null : { ticker: m.ticker, ...r };
};

// Synthetic data only: invented tickers and values.
const SERIES = 'KXSYNTEST';
const dec = (t: string): ExactDecimal => parseExactDecimal(t)!;

let n = 0;
type Kind = 'less' | 'less_or_equal' | 'greater' | 'greater_or_equal' | 'between';
/** A market from a compact spec: `['less', '71']`, `['between', '71', '72']`, `['greater', '76']`. */
function mk(kind: Kind, a: string, b?: string, extra: Partial<ProofMarket> = {}): ProofMarket {
  n += 1;
  const ticker = `${SERIES}-E-M${n}`;
  if (kind === 'between') return { ticker, strikeType: kind, floorStrike: a, capStrike: b ?? null, unreadable: [], isProvisional: false, ...extra };
  if (kind === 'less' || kind === 'less_or_equal') return { ticker, strikeType: kind, floorStrike: null, capStrike: a, unreadable: [], isProvisional: false, ...extra };
  return { ticker, strikeType: kind, floorStrike: a, capStrike: null, unreadable: [], isProvisional: false, ...extra };
}

function resolutionFile(r: string) {
  return parseResolutions({ version: 1, entries: [{ series: SERIES, resolution: r, source: 'invented for a test', checked: '2026-11-11' }] });
}

/** Past results that pass on any grid used here: 12 events, each with one market settled on 72. */
function passingPast(): PastResults {
  const markets: SettledMarket[] = [];
  for (let e = 1; e <= 12; e++) markets.push({ ticker: `${SERIES}-P${e}-T72`, eventTicker: `${SERIES}-P${e}`, result: 'yes', expirationValue: '72' });
  return { seriesTicker: SERIES, live: { kind: 'read', markets, skipped: 0 }, historical: { kind: 'not-made' } };
}

/** A proof input on which every condition but the grid holds, for these markets and resolution. */
function input(markets: ProofMarket[], r = '1', over: Partial<ProofInput> = {}): ProofInput {
  return {
    now: NOW,
    eventRead: { value: { event: { mutuallyExclusive: true, seriesTicker: SERIES }, markets, skipped: 0 }, readAt: NOW - 10 },
    series: { value: { ticker: SERIES }, readAt: NOW - 10 },
    payouts: new Map(markets.map((m) => [m.ticker, PAYS])),
    resolutions: resolutionFile(r),
    pastResults: passingPast(),
    createdTickers: [],
    sessionChanged: false,
    ...over,
  };
}

/** E1: `less` cap 71; `between` [71, 72], [73, 74], [75, 76]; `greater` floor 76, on whole units. Proven. */
function e1(): ProofMarket[] {
  return [mk('less', '71'), mk('between', '71', '72'), mk('between', '73', '74'), mk('between', '75', '76'), mk('greater', '76')];
}

describe('the worked examples E1 to E11', () => {
  const rows: { id: string; markets: () => ProofMarket[]; r: string; from: string; to: string; fault: { kind: 'gap' | 'overlap'; at: string } | null }[] = [
    { id: 'E1', markets: e1, r: '1', from: '70', to: '77', fault: null },
    { id: 'E2', markets: () => [mk('less', '77'), mk('between', '77', '78'), mk('between', '79', '80'), mk('greater', '81')], r: '1', from: '76', to: '82', fault: { kind: 'gap', at: '81' } },
    {
      id: 'E3',
      markets: () => [mk('less', '4000'), mk('between', '4000', '4024.9999'), mk('between', '4025', '4049.9999'), mk('greater', '4049.9999')],
      r: '0.01',
      from: '3999.99',
      to: '4050',
      fault: null,
    },
    {
      id: "E3'",
      markets: () => [mk('less', '4000'), mk('between', '4000', '4024.9999'), mk('between', '4025', '4049.9999'), mk('greater', '4049.9999')],
      r: '0.00001',
      from: '3999.99999',
      to: '4049.99991',
      fault: { kind: 'gap', at: '4024.99991' },
    },
    {
      id: 'E4',
      markets: () => [mk('less', '50000'), mk('between', '50000', '50249.99'), mk('between', '50250', '50499.99'), mk('greater', '50499.99')],
      r: '0.01',
      from: '49999.99',
      to: '50500',
      fault: null,
    },
    {
      id: "E4'",
      markets: () => [mk('less', '50000'), mk('between', '50000', '50249.99'), mk('between', '50250', '50499.99'), mk('greater', '50499.99')],
      r: '0.001',
      from: '49999.999',
      to: '50499.991',
      fault: { kind: 'gap', at: '50249.991' },
    },
    { id: 'E5', markets: () => [mk('less', '71'), mk('between', '71', '72'), mk('between', '72', '73'), mk('greater', '73')], r: '1', from: '70', to: '74', fault: { kind: 'overlap', at: '72' } },
    { id: 'E6', markets: () => [mk('less', '71'), mk('between', '72', '73'), mk('greater', '73')], r: '1', from: '70', to: '74', fault: { kind: 'gap', at: '71' } },
    { id: 'E7', markets: () => [mk('less', '70'), mk('less', '72'), mk('between', '72', '73'), mk('greater', '73')], r: '1', from: '69', to: '74', fault: { kind: 'overlap', at: '69' } },
    { id: 'E8', markets: () => [mk('less', '-10'), mk('between', '-10', '-6'), mk('greater', '-6')], r: '1', from: '-11', to: '-5', fault: null },
    { id: 'E9', markets: () => [mk('less_or_equal', '70'), mk('between', '71', '72'), mk('greater_or_equal', '73')], r: '1', from: '69', to: '74', fault: null },
    { id: 'E10', markets: () => [mk('less', '70.5'), mk('between', '70.5', '72.5'), mk('greater', '72.5')], r: '1', from: '70', to: '73', fault: null },
    { id: 'E11', markets: () => [mk('less', '-10.5'), mk('between', '-10.5', '-5.5'), mk('greater', '-5.5')], r: '1', from: '-11', to: '-5', fault: null },
  ];

  it.each(rows)('$id', ({ markets, r, from, to, fault }) => {
    const ms = markets();
    const grid = checkGrid(ms.map((m) => boundsOf(m)!), dec(r));
    expect([grid.from, grid.to]).toEqual([from, to]);
    const proof = proveCoverage(input(ms, r));
    if (fault === null) {
      expect(grid.fault).toBeNull();
      expect(proof.kind).toBe('proven');
    } else {
      expect(grid.fault).toMatchObject(fault);
      expect(proof).toMatchObject({ kind: 'not-proven', reason: 'grid', grid: fault });
    }
  });

  it('names the markets holding an overlap value', () => {
    const ms = [mk('less', '71'), mk('between', '71', '72'), mk('between', '72', '73'), mk('greater', '73')]; // E5
    const proof = proveCoverage(input(ms));
    expect(proof).toMatchObject({ reason: 'grid', grid: { kind: 'overlap', at: '72', ticker: ms[1]!.ticker }, tickers: [ms[1]!.ticker, ms[2]!.ticker] });
  });
});

describe('the grid rule: several failures and a market with no value', () => {
  it('reports the lowest of a gap and an overlap', () => {
    const ms = [mk('less', '71'), mk('between', '72', '73'), mk('between', '73', '74'), mk('greater', '74')];
    expect(proveCoverage(input(ms))).toMatchObject({ reason: 'grid', grid: { kind: 'gap', at: '71' } });
  });

  it('reports the lowest of two overlaps and two gaps, wherever the markets sit in the list', () => {
    const ms = [mk('greater', '80'), mk('between', '77', '78'), mk('between', '78', '79'), mk('between', '74', '75'), mk('less', '72')];
    expect(checkGrid(ms.map((m) => boundsOf(m)!), dec('1')).fault).toMatchObject({ kind: 'gap', at: '72' });
  });

  it('fails a `between` [70.5, 70.5] on whole units by naming it, with no grid value', () => {
    const odd = mk('between', '70.5', '70.5');
    const ms = [mk('less', '71'), odd, mk('between', '71', '72'), mk('greater', '72')];
    const proof = proveCoverage(input(ms));
    expect(proof).toMatchObject({ kind: 'not-proven', reason: 'grid', grid: { kind: 'no-value', ticker: odd.ticker }, tickers: [odd.ticker] });
    expect(proof.kind === 'not-proven' && proof.grid?.at).toBeUndefined();
  });

  it('reports a gap or an overlap before a market with no value', () => {
    const ms = [mk('less', '71'), mk('between', '70.5', '70.5'), mk('between', '72', '73'), mk('greater', '73')];
    const grid = checkGrid(ms.map((m) => boundsOf(m)!), dec('1'));
    expect(grid.fault).toMatchObject({ kind: 'gap', at: '71' });
    expect(grid.noValue).toEqual([ms[1]!.ticker]);
  });

  it('proves bounds a fine unit clear of the grid values, and finds the gap when a bound sits a fine unit past one', () => {
    // r = 0.5 with bounds at 4 decimals: 71.4999 is just under the grid value 71.5.
    const ms = [mk('less', '71'), mk('between', '71', '71.4999'), mk('between', '71.5', '72'), mk('greater', '72')];
    expect(proveCoverage(input(ms, '0.5')).kind).toBe('proven');
    const gap = [mk('less', '71'), mk('between', '71', '71.4999'), mk('between', '71.5001', '72'), mk('greater', '72')];
    expect(proveCoverage(input(gap, '0.5'))).toMatchObject({ reason: 'grid', grid: { kind: 'gap', at: '71.5' } });
  });
});

describe('the event conditions', () => {
  it('proves E1 with every condition met, recording the markets checked and the read used', () => {
    const ms = e1();
    expect(proveCoverage(input(ms))).toEqual({
      kind: 'proven',
      checked: ms.map((m) => m.ticker),
      readAt: NOW - 10,
      keys: ms.map((m) => ({ ticker: m.ticker, strikeType: m.strikeType, floorStrike: m.floorStrike, capStrike: m.capStrike })),
    });
  });

  it('is not proven from catalog rows alone, with no fresh event read', () => {
    expect(proveCoverage(input(e1(), '1', { eventRead: null }))).toEqual({ kind: 'not-proven', reason: 'no-fresh-event-read' });
  });

  it('is not proven when the event is not mutually exclusive', () => {
    const i = input(e1());
    i.eventRead!.value.event.mutuallyExclusive = false;
    expect(proveCoverage(i)).toMatchObject({ kind: 'not-proven', reason: 'not-mutually-exclusive' });
  });

  it('never proves a threshold event ("above X", not mutually exclusive)', () => {
    const ms = [mk('greater', '100'), mk('greater', '200'), mk('greater', '300'), mk('greater', '400')];
    const i = input(ms);
    i.eventRead!.value.event.mutuallyExclusive = false;
    expect(proveCoverage(i)).toMatchObject({ reason: 'not-mutually-exclusive' });
  });

  it('is not proven when the series is unknown, another series, or a row is older than an hour', () => {
    expect(proveCoverage(input(e1(), '1', { series: null }))).toMatchObject({ reason: 'event-or-series-unknown' });
    expect(proveCoverage(input(e1(), '1', { series: { value: { ticker: 'KXSYNOTHER' }, readAt: NOW } }))).toMatchObject({ reason: 'event-or-series-unknown' });
    expect(proveCoverage(input(e1(), '1', { series: { value: { ticker: SERIES }, readAt: NOW - 3601 } }))).toMatchObject({ reason: 'event-or-series-unknown' });
    expect(proveCoverage(input(e1(), '1', { series: { value: { ticker: SERIES }, readAt: NOW - 3600 } })).kind).toBe('proven');
    const old = input(e1());
    old.eventRead!.readAt = NOW - 3601;
    expect(proveCoverage(old)).toMatchObject({ reason: 'event-or-series-unknown' });
    old.eventRead!.readAt = NOW - 3600;
    expect(proveCoverage(old).kind).toBe('proven');
  });

  it('is not proven when the event read skipped a market', () => {
    const i = input(e1());
    i.eventRead!.value.skipped = 1;
    expect(proveCoverage(i)).toMatchObject({ reason: 'skipped-markets' });
  });

  it('is not proven when a market fails the $1 test, is unknown, or has no result', () => {
    const ms = e1();
    for (const bad of [{ kind: 'fraction', reason: 'custom-strike' }, { kind: 'unknown', fields: ['notional_value'] }] as PayoutResult[]) {
      const i = input(ms);
      (i.payouts as Map<string, PayoutResult>).set(ms[2]!.ticker, bad);
      expect(proveCoverage(i)).toMatchObject({ reason: 'market-not-one-dollar', tickers: [ms[2]!.ticker] });
    }
    const missing = input(ms);
    (missing.payouts as Map<string, PayoutResult>).delete(ms[0]!.ticker);
    expect(proveCoverage(missing)).toMatchObject({ reason: 'market-not-one-dollar', tickers: [ms[0]!.ticker] });
  });

  it('is not proven when a market has no numeric bounds', () => {
    const cases: ProofMarket[] = [
      { ticker: `${SERIES}-X1`, strikeType: 'greater', floorStrike: null, capStrike: null, unreadable: [], isProvisional: false }, // a greater with no floor
      { ticker: `${SERIES}-X2`, strikeType: 'greater', floorStrike: '76', capStrike: '90', unreadable: [], isProvisional: false }, // a greater with a cap
      { ticker: `${SERIES}-X3`, strikeType: 'between', floorStrike: '74', capStrike: '73', unreadable: [], isProvisional: false }, // floor > cap
      { ticker: `${SERIES}-X4`, strikeType: 'greater', floorStrike: '{"v":76}', capStrike: null, unreadable: [], isProvisional: false }, // a floor kept as text
      { ticker: `${SERIES}-X5`, strikeType: 'greater', floorStrike: '76', capStrike: null, isProvisional: false, unreadable: ['floor_strike'] }, // a live mark
    ];
    for (const bad of cases) {
      const ms = [...e1().slice(0, 4), bad];
      expect(proveCoverage(input(ms)), bad.ticker).toMatchObject({ reason: 'no-numeric-bounds', tickers: [bad.ticker] });
    }
  });

  it('is not proven without both tails', () => {
    const noLower = e1().slice(1);
    expect(proveCoverage(input(noLower))).toMatchObject({ reason: 'no-tail' });
    const noUpper = e1().slice(0, 4);
    expect(proveCoverage(input(noUpper))).toMatchObject({ reason: 'no-tail' });
    expect(proveCoverage(input([]))).toMatchObject({ reason: 'no-tail' });
  });

  it('is not proven without a resolution: no entry, or an invalid file', () => {
    const other = parseResolutions({ version: 1, entries: [{ series: 'KXSYNOTHER', resolution: '1', source: 'invented', checked: '2026-11-11' }] });
    expect(proveCoverage(input(e1(), '1', { resolutions: other }))).toMatchObject({ reason: 'no-resolution' });
    expect(proveCoverage(input(e1(), '0'))).toMatchObject({ reason: 'no-resolution' }); // the file is invalid
    expect(proveCoverage(input(e1(), '01'))).toMatchObject({ reason: 'no-resolution' });
  });

  it('is not proven on a resolution of 0, whatever file it came from', () => {
    const zero: Resolutions = {
      valid: true,
      entries: [{ series: SERIES, pattern: null, resolution: { units: 0n, scale: 0 }, resolutionText: '0', unit: null, source: 'invented for a test', checked: '2026-11-11', note: null }],
    };
    expect(proveCoverage(input(e1(), '1', { resolutions: zero }))).toMatchObject({ kind: 'not-proven', reason: 'no-resolution' });
  });

  it('is not proven when the past results fail or have not been read', () => {
    expect(proveCoverage(input(e1(), '1', { pastResults: null }))).toMatchObject({ reason: 'past-results' });
    expect(proveCoverage(input(e1(), '1', { pastResults: { seriesTicker: SERIES, live: { kind: 'failed', status: 500 }, historical: { kind: 'not-made' } } }))).toMatchObject({ reason: 'past-results' });
    const offGrid = passingPast();
    (offGrid.live as { markets: SettledMarket[] }).markets[0]!.expirationValue = '71.5';
    expect(proveCoverage(input(e1(), '1', { pastResults: offGrid }))).toMatchObject({ reason: 'past-results' });
  });

  it('says why the past results failed: off the grid with the value (a bracket label stays off it), too few events, a failed read, unreadable records, another series', () => {
    const withMarkets = (markets: SettledMarket[], over: Partial<PastResults> = {}): PastResults => ({ seriesTicker: SERIES, live: { kind: 'read', markets, skipped: 0 }, historical: { kind: 'not-made' }, ...over });
    const why = (past: PastResults | null) => proveCoverage(input(e1(), '1', { pastResults: past }));
    const label = passingPast();
    (label.live as { markets: SettledMarket[] }).markets[3]!.expirationValue = '70° to 71°';
    expect(why(label)).toEqual({ kind: 'not-proven', reason: 'past-results', pastResults: { reason: 'off-grid', ticker: `${SERIES}-P4-T72`, value: '70° to 71°' } });
    const few = passingPast();
    (few.live as { markets: SettledMarket[] }).markets.length = 5;
    expect(why(few)).toMatchObject({ reason: 'past-results', pastResults: { reason: 'too-few-events' } });
    expect(why(null)).toMatchObject({ pastResults: { reason: 'read-failed' } });
    expect(why(withMarkets([], { live: { kind: 'failed', status: 500 } }))).toMatchObject({ pastResults: { reason: 'read-failed' } });
    expect(why(withMarkets([], { live: { kind: 'read', markets: [], skipped: 1 } }))).toMatchObject({ pastResults: { reason: 'unreadable-records' } });
  });

  it('is not proven on past results read for another series, however clean they are', () => {
    const other = { ...passingPast(), seriesTicker: 'KXSYNOTHER' };
    expect(proveCoverage(input(e1(), '1', { pastResults: other }))).toEqual({ kind: 'not-proven', reason: 'past-results', pastResults: { reason: 'other-series', value: 'KXSYNOTHER' } });
  });

  it('is not proven with a provisional market: true, or unreadable (an is_provisional that is not a boolean, such as "yes")', () => {
    for (const v of [true, 'unreadable'] as const) {
      const ms = e1();
      ms[1] = { ...ms[1]!, isProvisional: v };
      expect(proveCoverage(input(ms)), String(v)).toMatchObject({ reason: 'provisional', tickers: [ms[1]!.ticker] });
    }
  });

  it('proves an event whose markets are all not provisional (the parser reads an absent or null is_provisional as false)', () => {
    const ms = e1();
    expect(ms.every((m) => m.isProvisional === false)).toBe(true);
    expect(proveCoverage(input(ms)).kind).toBe('proven');
  });

  it('gives the first failing condition, in the order the reasons are listed', () => {
    const ms = e1();
    const i = input(ms, '1', { pastResults: null, createdTickers: [`${SERIES}-E-NEW`], sessionChanged: true });
    i.eventRead!.value.skipped = 1;
    ms[0] = { ...ms[0]!, isProvisional: true };
    expect(proveCoverage(i)).toMatchObject({ reason: 'skipped-markets' });
    i.eventRead!.value.skipped = 0;
    expect(proveCoverage(i)).toMatchObject({ reason: 'past-results' });
    i.pastResults = passingPast();
    expect(proveCoverage(i)).toMatchObject({ reason: 'created-not-listed' });
    i.createdTickers = [];
    expect(proveCoverage(i)).toMatchObject({ reason: 'session-changed' });
    i.sessionChanged = false;
    expect(proveCoverage(i)).toMatchObject({ reason: 'provisional' });
  });
});

describe('the proof records the strikes it read', () => {
  it('records each market\'s strike type and bounds, and a proof covers only those', () => {
    const ms = e1();
    const proof = proveCoverage(input(ms));
    expect(proofCovers(proof, ms)).toBe(true);
    const moved = ms.map((m, i) => (i === 2 ? { ...m, floorStrike: '72.5' } : m));
    expect(proofCovers(proof, moved)).toBe(false);
  });
});

describe('freshness, through the shared isOld', () => {
  it('lets a row exactly an hour old stand, refuses one a second older, and refuses a time that is not a number', () => {
    const at = (readAt: number, seriesReadAt = NOW - 10) => {
      const i = input(e1());
      i.eventRead!.readAt = readAt;
      i.series!.readAt = seriesReadAt;
      return proveCoverage(i).kind;
    };
    expect(at(NOW - 3600)).toBe('proven');
    expect(at(NOW - 3601)).toBe('not-proven');
    expect(at(NOW - 10, NOW - 3601)).toBe('not-proven');
    expect(at(Number.NaN)).toBe('not-proven');
    expect(at(NOW - 10, Number.NaN)).toBe('not-proven');
  });
});

describe('the voids', () => {
  const NEW = `${SERIES}-E-NEW`;
  const withNew = (): ProofMarket[] => {
    // E1 with its top bracket split, so the new market completes it: [75, 75] and [76, 76] in place of [75, 76].
    const ms = e1();
    return [ms[0]!, ms[1]!, ms[2]!, mk('between', '75', '75'), { ticker: NEW, strikeType: 'between', floorStrike: '76', capStrike: '76', unreadable: [], isProvisional: false }, ms[4]!];
  };

  it('a created message voids the proof at once', () => {
    expect(proveCoverage(input(e1(), '1', { createdTickers: [NEW] }))).toMatchObject({ reason: 'created-not-listed', tickers: [NEW] });
  });

  it('a read that lists the new ticker lets the proof stand again', () => {
    expect(proveCoverage(input(withNew(), '1', { createdTickers: [NEW] })).kind).toBe('proven');
  });

  it('a created message, then a read without the ticker, stays not proven', () => {
    const reread = input(e1(), '1', { createdTickers: [NEW] });
    reread.eventRead!.readAt = NOW - 1; // a newer read, still without the ticker
    expect(proveCoverage(reread)).toMatchObject({ reason: 'created-not-listed', tickers: [NEW] });
  });

  it('a second created message while the first is still missing keeps it void', () => {
    const SECOND = `${SERIES}-E-SECOND`;
    expect(proveCoverage(input(withNew(), '1', { createdTickers: [NEW, SECOND] }))).toMatchObject({ reason: 'created-not-listed', tickers: [SECOND] });
    expect(proveCoverage(input(e1(), '1', { createdTickers: [NEW, SECOND, NEW] }))).toMatchObject({ reason: 'created-not-listed', tickers: [NEW, SECOND] });
  });

  it('a session change voids the proof until the next read', () => {
    expect(proveCoverage(input(e1(), '1', { sessionChanged: true }))).toMatchObject({ reason: 'session-changed' });
    expect(proveCoverage(input(e1(), '1', { sessionChanged: false })).kind).toBe('proven');
  });
});

describe('the past-results check (r = 1 unless said)', () => {
  const R1 = dec('1');
  /** `events` events of `per` markets each, every value `value`. */
  function settled(prefix: string, events: number, per = 1, value: string | null = '72', result: string | null = 'yes'): SettledMarket[] {
    const out: SettledMarket[] = [];
    for (let e = 1; e <= events; e++) for (let m = 1; m <= per; m++) out.push({ ticker: `${prefix}${e}-M${m}`, eventTicker: `${prefix}${e}`, result, expirationValue: value });
    return out;
  }
  const live = (markets: SettledMarket[], historical: PastResults['historical'] = { kind: 'not-made' }): PastResults => ({ seriesTicker: SERIES, live: { kind: 'read', markets, skipped: 0 }, historical });
  const read = (markets: SettledMarket[], skipped = 0) => ({ kind: 'read' as const, markets, skipped });

  it('passes 12 events with values on the grid', () => {
    expect(checkPastResults(live(settled('KXSYNTEST-A', 12)), R1)).toEqual({ ok: true, events: 12 });
  });

  it('fails 9 events, the historical request returning nothing; and 200 settled markets from 9 events (events are counted, not markets)', () => {
    expect(checkPastResults(live(settled('KXSYNTEST-A', 9), read([])), R1)).toEqual({ ok: false, why: 'too-few-events', events: 9 });
    const many = settled('KXSYNTEST-A', 9, 23).slice(0, 200);
    expect(many).toHaveLength(200);
    expect(checkPastResults(live(many, read([])), R1)).toEqual({ ok: false, why: 'too-few-events', events: 9 });
    expect(checkPastResults(live(settled('KXSYNTEST-A', 10)), R1)).toEqual({ ok: true, events: 10 });
  });

  it('fails 9 events plus a tenth whose only market has no settled value (a skipped market does not count its event)', () => {
    const ms = [...settled('KXSYNTEST-A', 9), ...settled('KXSYNTEST-B', 1, 1, null)];
    expect(checkPastResults(live(ms, read([])), R1)).toEqual({ ok: false, why: 'too-few-events', events: 9 });
  });

  it('adds the historical tier: 6 events live and 5 more historical pass', () => {
    expect(checkPastResults(live(settled('KXSYNTEST-A', 6), read(settled('KXSYNTEST-H', 5))), R1)).toEqual({ ok: true, events: 11 });
  });

  it('counts a ticker found in both tiers once, keeping the live copy', () => {
    const liveTier = settled('KXSYNTEST-A', 9);
    // The same ticker again in the historical tier, as if it named a tenth event: de-duplicated by ticker, it adds none.
    const copy = { ...liveTier[0]!, eventTicker: 'KXSYNTEST-Z' };
    expect(checkPastResults(live(liveTier, read([copy])), R1)).toEqual({ ok: false, why: 'too-few-events', events: 9 });
    expect(checkPastResults(live(liveTier, read([copy, ...settled('KXSYNTEST-H', 1)])), R1)).toEqual({ ok: true, events: 10 });
  });

  it('checks the grid on every copy of a ticker, and de-duplicates only the event count', () => {
    const liveTier = settled('KXSYNTEST-A', 12);
    const bad = { ...liveTier[0]!, expirationValue: '71.5' }; // the same ticker, a later copy off the grid
    expect(checkPastResults(live(liveTier, read([bad])), R1)).toEqual({ ok: false, why: 'off-grid', ticker: liveTier[0]!.ticker, value: '71.5' });
    const label = { ...liveTier[1]!, expirationValue: '70° to 71°' };
    expect(checkPastResults(live([...liveTier, label]), R1)).toMatchObject({ ok: false, why: 'off-grid', value: '70° to 71°' });
  });

  it('fails a skipped count that is anything but 0, including one that is not a number', () => {
    for (const skipped of [1, -1, Number.NaN]) {
      expect(checkPastResults({ seriesTicker: SERIES, live: read(settled('KXSYNTEST-A', 12), skipped), historical: { kind: 'not-made' } }, R1), String(skipped)).toMatchObject({ ok: false, why: 'unreadable-records' });
      expect(checkPastResults(live(settled('KXSYNTEST-A', 6), read(settled('KXSYNTEST-H', 6), skipped)), R1), String(skipped)).toMatchObject({ ok: false, why: 'unreadable-records' });
    }
  });

  it('fails when a read failed', () => {
    expect(checkPastResults({ seriesTicker: SERIES, live: { kind: 'failed', status: null }, historical: { kind: 'not-made' } }, R1)).toEqual({ ok: false, why: 'read-failed' });
    expect(checkPastResults(live(settled('KXSYNTEST-A', 6), { kind: 'failed', status: 503 }), R1)).toEqual({ ok: false, why: 'read-failed' });
  });

  it('fails when a request left out records it could not read, since they could hide a value off the grid', () => {
    expect(checkPastResults({ seriesTicker: SERIES, live: read(settled('KXSYNTEST-A', 12), 1), historical: { kind: 'not-made' } }, R1)).toEqual({ ok: false, why: 'unreadable-records', skipped: 1 });
    expect(checkPastResults(live(settled('KXSYNTEST-A', 6), read(settled('KXSYNTEST-H', 6), 2)), R1)).toEqual({ ok: false, why: 'unreadable-records', skipped: 2 });
  });

  it('skips a market with an empty result or an empty expiration value, and the rest decide', () => {
    const ms = [
      ...settled('KXSYNTEST-A', 10),
      { ticker: 'KXSYNTEST-V1-M1', eventTicker: 'KXSYNTEST-V1', result: '', expirationValue: '71.5' }, // voided: skipped, even off the grid
      { ticker: 'KXSYNTEST-V2-M1', eventTicker: 'KXSYNTEST-V2', result: null, expirationValue: 'abc' },
      { ticker: 'KXSYNTEST-V3-M1', eventTicker: 'KXSYNTEST-V3', result: 'yes', expirationValue: '' },
      { ticker: 'KXSYNTEST-V4-M1', eventTicker: 'KXSYNTEST-V4', result: 'no', expirationValue: null },
    ];
    expect(checkPastResults(live(ms), R1)).toEqual({ ok: true, events: 10 });
  });

  it('fails a value off the grid or one that does not parse; passes a negative one on it', () => {
    const one = (value: string, r = R1) => checkPastResults(live([...settled('KXSYNTEST-A', 11), { ticker: 'KXSYNTEST-X-M1', eventTicker: 'KXSYNTEST-X', result: 'yes', expirationValue: value }]), r);
    expect(one('71.5')).toEqual({ ok: false, why: 'off-grid', ticker: 'KXSYNTEST-X-M1', value: '71.5' });
    expect(one('abc')).toMatchObject({ ok: false, why: 'off-grid' });
    expect(one('-3')).toEqual({ ok: true, events: 12 });
    expect(one('1e3')).toMatchObject({ ok: false, why: 'off-grid' }); // not a plain decimal
    expect(one(' 72')).toMatchObject({ ok: false, why: 'off-grid' });
    expect(one('7.10', dec('0.1'))).toEqual({ ok: true, events: 12 });
    expect(one('7.15', dec('0.1'))).toMatchObject({ ok: false, why: 'off-grid', value: '7.15' });
    expect(one('-7.15', dec('0.1'))).toMatchObject({ ok: false, why: 'off-grid' });
  });

  it('shows the limit on markets per event: two requests of 200 reach 10 events only with small enough events', () => {
    // Each tier is cut at 200 markets; the historical tier holds older events than the live one.
    const tier = (prefix: string, per: number) => settled(prefix, 10, per).slice(0, 200);
    expect(checkPastResults(live(tier('KXSYNTEST-A', 40), read(tier('KXSYNTEST-H', 40))), R1)).toEqual({ ok: true, events: 10 });
    expect(checkPastResults(live(tier('KXSYNTEST-A', 50), read(tier('KXSYNTEST-H', 50))), R1)).toEqual({ ok: false, why: 'too-few-events', events: 8 });
  });
});

// ---- The property test: the candidate method equals a scan of every grid value ---------------------------------

/** Units at scale 4 as decimal text, written independently of the module under test. */
function text4(u: number): string {
  const neg = u < 0;
  const s = String(Math.abs(u)).padStart(5, '0');
  return `${neg ? '-' : ''}${s.slice(0, -4)}.${s.slice(-4)}`;
}

interface Scan {
  first: { kind: 'gap' | 'overlap'; at: bigint } | null;
  noValue: string[];
  lo: bigint;
  hi: bigint;
}

/** Brute force at scale 4: every grid value from the largest below the lowest bound to the smallest above the highest. */
function scan(markets: MarketBounds[], r4: bigint): Scan {
  const s4 = (d: ExactDecimal) => d.units * 10n ** BigInt(4 - d.scale);
  const ends = markets.flatMap((m) => [m.lower, m.upper].filter((b) => b !== null).map((b) => s4(b!.value)));
  const L = ends.reduce((a, b) => (b < a ? b : a));
  const H = ends.reduce((a, b) => (b > a ? b : a));
  let kLo = 0n;
  while (kLo * r4 >= L) kLo -= 1n;
  while ((kLo + 1n) * r4 < L) kLo += 1n;
  let kHi = 0n;
  while (kHi * r4 <= H) kHi += 1n;
  while ((kHi - 1n) * r4 > H) kHi -= 1n;
  const held = markets.map(() => false);
  let first: Scan['first'] = null;
  for (let k = kLo; k <= kHi; k++) {
    const g = k * r4;
    let count = 0;
    markets.forEach((m, i) => {
      const lo = m.lower === null || g > s4(m.lower.value) || (m.lower.inclusive && g === s4(m.lower.value));
      const hi = m.upper === null || g < s4(m.upper.value) || (m.upper.inclusive && g === s4(m.upper.value));
      if (lo && hi) {
        count += 1;
        held[i] = true;
      }
    });
    if (first === null && count !== 1) first = { kind: count === 0 ? 'gap' : 'overlap', at: g };
  }
  return { first, noValue: markets.filter((_, i) => !held[i]).map((m) => m.ticker), lo: kLo * r4, hi: kHi * r4 };
}

describe('the grid rule equals a brute-force scan of every grid value (property test)', () => {
  const KINDS: Kind[] = ['less', 'less_or_equal', 'greater', 'greater_or_equal', 'between'];
  const RESOLUTIONS = ['1', '0.5', '0.01'];

  it('agrees on pass or fail, the first failing value and the markets with no value, on 3,000 random events', () => {
    const next = rng(20261111);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
    let proven = 0;
    let gaps = 0;
    let overlaps = 0;
    let noValues = 0;
    for (let trial = 0; trial < 3000; trial++) {
      const r = pick(RESOLUTIONS);
      const r4 = Math.round(Number(r) * 10000); // 10000, 5000 or 100: integers, so this float is exact
      // A bound on the grid, or off it: half a step, or one unit of scale 4 either side of a grid value.
      const bound = (k: number) => k * r4 + pick([0, 0, 0, r4 / 2, 1, -1]);
      const count = 2 + Math.floor(next() * 5);
      const markets: Omit<StrikeFields, 'unreadable'>[] = [];
      const mode = next();
      if (mode < 0.6) {
        // A ladder close to valid: cut points on the grid, each bracket's cap a step, a unit or nothing under the next cut.
        let k = Math.floor(next() * 20) - 10;
        const cuts: number[] = [];
        for (let i = 0; i < count - 1; i++) {
          k += 1 + Math.floor(next() * 3);
          cuts.push(k * r4);
        }
        markets.push({ ticker: `T${trial}-0`, strikeType: pick(['less', 'less_or_equal']), floorStrike: null, capStrike: text4(cuts[0]! - pick([0, 0, r4])) });
        for (let i = 0; i + 1 < cuts.length; i++) markets.push({ ticker: `T${trial}-${i + 1}`, strikeType: 'between', floorStrike: text4(cuts[i]!), capStrike: text4(cuts[i + 1]! - pick([r4, r4, 1, 0])) });
        markets.push({ ticker: `T${trial}-${count}`, strikeType: pick(['greater', 'greater_or_equal']), floorStrike: text4(cuts[cuts.length - 1]! - pick([r4, r4, 1, 0])), capStrike: null });
        if (mode < 0.2) {
          // A narrow bracket between two grid values, inserted anywhere: it holds no grid value.
          const at = cuts[Math.floor(next() * cuts.length)]! + pick([1, r4 / 2]);
          markets.splice(Math.floor(next() * (markets.length + 1)), 0, { ticker: `T${trial}-N`, strikeType: 'between', floorStrike: text4(at), capStrike: text4(at + pick([0, 1])) });
        }
      } else {
        for (let i = 0; i < count; i++) {
          const kind = pick(KINDS);
          const a = bound(Math.floor(next() * 17) - 8);
          const b = bound(Math.floor(next() * 17) - 8);
          if (kind === 'between') markets.push({ ticker: `T${trial}-${i}`, strikeType: kind, floorStrike: text4(Math.min(a, b)), capStrike: text4(Math.max(a, b)) });
          else if (kind.startsWith('less')) markets.push({ ticker: `T${trial}-${i}`, strikeType: kind, floorStrike: null, capStrike: text4(a) });
          else markets.push({ ticker: `T${trial}-${i}`, strikeType: kind, floorStrike: text4(a), capStrike: null });
        }
      }
      const bounds = markets.map((m) => boundsOf(m)!);
      expect(bounds.every((b) => b !== null)).toBe(true);
      const want = scan(bounds, BigInt(r4));
      const got = checkGrid(bounds, dec(r));
      const where = `trial ${trial}, r ${r}: ${JSON.stringify(markets.map((m) => [m.strikeType, m.floorStrike, m.capStrike]))}`;

      expect(compareExact(dec(got.from!), { units: want.lo, scale: 4 }), where).toBe(0);
      expect(compareExact(dec(got.to!), { units: want.hi, scale: 4 }), where).toBe(0);
      expect(got.noValue, where).toEqual(want.noValue);
      if (want.first !== null) {
        expect(got.fault?.kind, where).toBe(want.first.kind);
        expect(compareExact(dec(got.fault!.at!), { units: want.first.at, scale: 4 }), where).toBe(0);
        if (want.first.kind === 'gap') gaps += 1;
        else overlaps += 1;
      } else if (want.noValue.length > 0) {
        expect(got.fault, where).toEqual({ kind: 'no-value', ticker: want.noValue[0] });
        expect(got.tickers, where).toEqual(want.noValue);
        noValues += 1;
      } else {
        expect(got.fault, where).toBeNull();
        proven += 1;
      }
    }
    // The random events reach every outcome, so the comparison means something.
    expect(Math.min(proven, gaps, overlaps, noValues)).toBeGreaterThan(20);
  });
});
