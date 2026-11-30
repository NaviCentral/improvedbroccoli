import { describe, expect, it } from 'vitest';
import type { PrivateFill } from '../live/private-messages';
import type { ExportRecord } from './ledger-export';
import { interestRecord, recordsYear } from './records-year';

const utc = (s: string): number => Date.parse(s);
const NOW = utc('2026-11-25T12:00:00Z');
const KXA = 'KXA-26JAN01-B1';

/** A fill toward YES (a buy of YES). */
const buy = (id: string, count: number, price: number, at: string, fee = 0, ticker = KXA): PrivateFill => ({
  tradeId: id, orderId: `o-${id}`, ticker, isTaker: true, outcomeSide: 'yes', yesPrice: price, count, fee, tsMs: utc(at), subaccount: 0,
});
/** A fill toward NO (a sale of YES). */
const sell = (id: string, count: number, price: number, at: string, fee = 0, ticker = KXA): PrivateFill => ({ ...buy(id, count, price, at, fee, ticker), outcomeSide: 'no' });

const rec = (kind: string, key: string, json: unknown, over: Partial<ExportRecord> = {}): ExportRecord => ({
  kind, key, tsMs: null, subaccount: null, json: typeof json === 'string' ? json : JSON.stringify(json), ...over,
});
const credit = (id: string, at: string | null, fields: Record<string, unknown>): ExportRecord =>
  rec('credit', id, { credit_id: id, type: 'promo', amount_dollars: '1.0000', ...fields }, { tsMs: at === null ? null : utc(at) });
const interest = (year: number, amount: unknown, entered: number): ExportRecord => rec('interest', String(year), { year, amount_dollars: amount, entered_ms: entered });

/** 3 contracts bought at 0.40 with a 0.021 fee, 2 sold at 0.60 with a 0.020 fee: one part sold, 1 contract still open. */
const partial = [buy('b1', 300, 4000, '2026-03-10T15:00:00Z', 21_000), sell('s1', 200, 6000, '2026-06-10T15:00:00Z', 20_000)];

describe('recordsYear: the lots', () => {
  it('box C: proceeds less the close fee, cost with the open fee, the gain', () => {
    const r = recordsYear(partial, [], 2026, NOW);
    expect(r).toMatchObject({ year: 2026, lots: 1, proceeds: '1.18', cost: '0.814', gain: '0.366' });
    expect(r.byBox).toEqual({ C: { lots: 1, proceeds: '1.18', cost: '0.814', gain: '0.366' }, F: { lots: 0, proceeds: '0.00', cost: '0.00', gain: '0.00' } });
  });

  it('the fees, and the gain before them', () => {
    const r = recordsYear(partial, [], 2026, NOW);
    expect(r.fees).toBe('0.034'); // 14,000 of the open fee and 20,000 of the close fee
    expect(r.gainWithoutFees).toBe('0.40');
  });

  it('a loss is a negative dollar text with two decimals', () => {
    const r = recordsYear([buy('b', 100, 7000, '2026-03-10T15:00:00Z'), sell('s', 100, 4000, '2026-03-11T15:00:00Z')], [], 2026, NOW);
    expect(r.gain).toBe('-0.30');
  });

  it('box F: acquired 2025-01-10, sold 2026-03-01', () => {
    const r = recordsYear([buy('b', 100, 5000, '2025-01-10T15:00:00Z'), sell('s', 100, 7000, '2026-03-01T15:00:00Z')], [], 2026, NOW);
    expect(r.byBox.F).toEqual({ lots: 1, proceeds: '0.70', cost: '0.50', gain: '0.20' });
    expect(r.byBox.C.lots).toBe(0);
  });

  it('a lot settled by a settlement record', () => {
    const settle = rec('settlement', 's1', { ticker: KXA, market_result: 'yes', yes_count_fp: '1.00', no_count_fp: '0.00' }, { subaccount: 0, tsMs: utc('2026-05-10T12:00:00Z') });
    const r = recordsYear([buy('b', 100, 3000, '2026-05-01T15:00:00Z')], [settle], 2026, NOW);
    expect(r).toMatchObject({ lots: 1, proceeds: '1.00', cost: '0.30', gain: '0.70', problems: { count: 0 } });
  });

  it('a lot settled by a market-result record', () => {
    const result = rec('market-result', KXA, { ticker: KXA, status: 'finalized', result: 'no', yes_payout: 0, settled_ms: utc('2026-05-10T12:00:00Z') }, { tsMs: utc('2026-05-10T12:00:00Z') });
    const r = recordsYear([buy('b', 100, 2000, '2026-05-01T15:00:00Z')], [result], 2026, NOW);
    expect(r).toMatchObject({ lots: 1, proceeds: '0.00', cost: '0.20', gain: '-0.20', problems: { count: 0 } });
  });

  it('puts a sale in the year of its US Eastern date: 04:30Z on 1 January is still 31 December', () => {
    const fills = [buy('b', 100, 4000, '2026-12-01T15:00:00Z'), sell('s', 100, 5000, '2027-01-01T04:30:00Z')];
    expect(recordsYear(fills, [], 2026, NOW).lots).toBe(1);
    expect(recordsYear(fills, [], 2027, NOW).lots).toBe(0);
  });
});

describe('recordsYear: open lots', () => {
  it('counts a lot opened in the year and open at its end, and one sold only afterwards, once each', () => {
    const fills = [...partial, buy('b2', 100, 5000, '2026-08-01T15:00:00Z', 0, 'KXB'), sell('s2', 100, 6000, '2027-02-01T15:00:00Z', 0, 'KXB')];
    // KXA's remaining part and KXB (sold in 2027) are open at the end of 2026
    expect(recordsYear(fills, [], 2026, NOW).openLots).toBe(2);
  });

  it('counts a lot opened after the year as not open in it, and a lot still open in the later year', () => {
    const fills = [...partial, buy('b2', 100, 5000, '2026-08-01T15:00:00Z', 0, 'KXB'), sell('s2', 100, 6000, '2027-02-01T15:00:00Z', 0, 'KXB')];
    expect(recordsYear(fills, [], 2025, NOW).openLots).toBe(0);
    expect(recordsYear(fills, [], 2027, NOW).openLots).toBe(1); // KXA's remainder
  });

  it('a lot closed in two parts after the year end is one lot', () => {
    const fills = [buy('b', 300, 4000, '2026-08-01T15:00:00Z'), sell('s1', 100, 5000, '2027-02-01T15:00:00Z'), sell('s2', 200, 5000, '2027-03-01T15:00:00Z')];
    expect(recordsYear(fills, [], 2026, NOW).openLots).toBe(1);
  });
});

describe('recordsYear: credits', () => {
  const at = '2026-04-01T12:00:00Z';

  it('adds an applied credit and counts a pending, failed or unknown one without adding it', () => {
    const r = recordsYear([], [credit('c1', at, { status: 'applied', amount_dollars: '0.5600' }), credit('c2', at, { status: 'pending' }), credit('c3', at, { status: 'failed' }), credit('c4', at, { status: 'unknown' })], 2026, NOW);
    expect(r.credits).toEqual({ total: '0.56', applied: 1, notApplied: 3, unreadable: 0 });
  });

  it('adds a negative applied credit as it is', () => {
    const r = recordsYear([], [credit('c1', at, { status: 'applied', amount_dollars: '5.250000' }), credit('c2', at, { status: 'applied', amount_dollars: '-8.5' })], 2026, NOW);
    expect(r.credits).toMatchObject({ total: '-3.25', applied: 2 });
  });

  it('counts a credit that can not be read: bad JSON, no status, an applied one with a bad amount', () => {
    const r = recordsYear([], [credit('c1', at, { status: 'applied', amount_dollars: '1.2345678' }), credit('c2', at, { status: undefined }), rec('credit', 'c3', '{oops', { tsMs: utc(at) })], 2026, NOW);
    expect(r.credits).toEqual({ total: '0.00', applied: 0, notApplied: 0, unreadable: 3 });
  });

  it("dates a credit by its own time, else its JSON's created_time; one with no time counts in every year", () => {
    const fromJson = credit('c1', null, { status: 'applied', amount_dollars: '2', created_time: '2026-04-01T12:00:00Z' });
    const noTime = credit('c2', null, { status: 'applied' });
    expect(recordsYear([], [fromJson, noTime], 2026, NOW).credits).toMatchObject({ total: '2.00', applied: 1, unreadable: 1 });
    expect(recordsYear([], [fromJson, noTime], 2025, NOW).credits).toMatchObject({ total: '0.00', applied: 0, unreadable: 1 });
  });

  it('puts a credit in the year of its US Eastern date', () => {
    const c = credit('c1', '2027-01-01T04:30:00Z', { status: 'applied', amount_dollars: '1.00' });
    expect(recordsYear([], [c], 2026, NOW).credits.applied).toBe(1);
    expect(recordsYear([], [c], 2027, NOW).credits.applied).toBe(0);
  });
});

describe('recordsYear: interest', () => {
  it('reads the typed amount at exactly two decimals', () => {
    expect(recordsYear([], [interest(2026, '12.3', 1_700_000_000_000)], 2026, NOW).interest).toEqual({ amount: '12.30', enteredMs: 1_700_000_000_000 });
    expect(recordsYear([], [interest(2026, '12', 5)], 2026, NOW).interest?.amount).toBe('12.00');
    expect(recordsYear([], [interest(2026, '007.5', 5)], 2026, NOW).interest?.amount).toBe('7.50');
  });

  it('is null for none, and for another year', () => {
    expect(recordsYear([], [interest(2026, null, 5)], 2026, NOW)).toMatchObject({ interest: null, problems: { count: 0 } });
    expect(recordsYear([], [interest(2025, '9.99', 5)], 2026, NOW).interest).toBeNull();
  });

  it('is null with a problem line when it can not be read', () => {
    for (const bad of ['12.345', 'abc', 12.5, undefined]) {
      expect(recordsYear([], [interest(2026, bad, 5)], 2026, NOW)).toMatchObject({ interest: null, problems: { count: 1, lines: ["The interest typed in for 2026 couldn't be read; type it in again."] } });
    }
  });

  it('takes the version entered last when there are two', () => {
    const r = recordsYear([], [interest(2026, '1.00', 100), interest(2026, '2.00', 300), interest(2026, '3.00', 200)], 2026, NOW);
    expect(r.interest).toEqual({ amount: '2.00', enteredMs: 300 });
  });
});

describe('recordsYear: years and the year asked', () => {
  it("lists the fills' and credits' US Eastern years and the current one, newest first, from 2000", () => {
    const fills = [buy('b', 100, 4000, '2025-06-01T15:00:00Z'), buy('b2', 100, 4000, '2027-01-01T04:30:00Z'), buy('b3', 100, 4000, '1999-06-01T15:00:00Z')];
    const r = recordsYear(fills, [credit('c', '2023-03-01T12:00:00Z', { status: 'applied' }), credit('c2', '2031-03-01T12:00:00Z', { status: 'applied' })], 2026, NOW);
    expect(r.years).toEqual([2026, 2025, 2023]);
  });

  it('lists a year whose only lots settled in it, with no fill or credit of its own', () => {
    const settle = rec('settlement', 's1', { ticker: KXA, market_result: 'yes' }, { subaccount: 0, tsMs: utc('2027-01-10T12:00:00Z') });
    expect(recordsYear([buy('b', 100, 4000, '2026-12-20T15:00:00Z')], [settle], 2028, utc('2028-06-01T12:00:00Z')).years).toEqual([2028, 2027, 2026]);
  });

  it('null asks for the current year in US Eastern: 2026-12-31 in New York is already 2027 in UTC', () => {
    expect(recordsYear([], [], null, utc('2027-01-01T04:30:00Z')).year).toBe(2026);
    expect(recordsYear([], [], null, utc('2027-01-01T05:30:00Z'))).toMatchObject({ year: 2027, years: [2027] });
  });
});

describe('recordsYear: problems', () => {
  it("names the lots' problems (as the lots give them), then a record left out, then the interest", () => {
    const settle = rec('settlement', 's1', { ticker: KXA, market_result: 'yes', yes_count_fp: '2.00', no_count_fp: '0.00' }, { subaccount: 0, tsMs: utc('2026-05-10T12:00:00Z') });
    const bad = rec('settlement', 's2', { ticker: KXA, market_result: 'maybe' }, { subaccount: 0 });
    const fills = [buy('b1', 300, 4000, '2026-05-01T15:00:00Z'), buy('b0', 0, 4000, '2026-05-02T15:00:00Z')];
    const r = recordsYear(fills, [settle, bad, interest(2026, 'x', 1)], 2026, NOW);
    expect(r.problems.lines).toEqual([
      `${KXA} (subaccount 0): fill b0 couldn't be read and is left out of the lots.`,
      `${KXA} (subaccount 0): Kalshi settled YES 2 · NO 0, the lots held YES 3 · NO 0 (settlement s1).`,
      'A settlement record couldn\'t be read and is left out: s2: result is not yes, no or scalar.',
      "The interest typed in for 2026 couldn't be read; type it in again.",
    ]);
    expect(r.problems.count).toBe(4);
  });

  it('names a repeated fill, a settlement without an id, records that disagree, lots open after the result, and a count finer than 0.01', () => {
    const at = (s: string) => ({ subaccount: 0, tsMs: utc(s) });
    const kxb = 'KXB-26JAN01-B1';
    const records = [
      rec('settlement', '', { ticker: KXA, market_result: 'yes' }, at('2026-05-10T12:00:00Z')),
      rec('settlement', 'b1', { ticker: kxb, market_result: 'yes', yes_count_fp: '1.005' }, at('2026-05-10T12:00:00Z')),
      rec('settlement', 'b2', { ticker: kxb, market_result: 'no' }, { subaccount: 1, tsMs: utc('2026-05-11T12:00:00Z') }),
    ];
    const fills = [buy('a1', 100, 4000, '2026-05-01T15:00:00Z'), buy('a1', 100, 4000, '2026-05-01T15:00:00Z'), buy('k1', 100, 4000, '2026-05-01T15:00:00Z', 0, kxb), buy('k2', 100, 4000, '2026-05-20T15:00:00Z', 0, kxb)];
    expect(recordsYear(fills, records, 2026, NOW).problems.lines).toEqual(expect.arrayContaining([
      `${KXA} (subaccount 0): fill a1 appears twice; it's counted once.`,
      `${KXA}: settlement record without an id couldn't be read in full.`,
      `${kxb} (subaccount 1): Kalshi's records of its settlement disagree (b2).`,
      `${kxb} (subaccount 0): lots are still open after the market settled (b1).`,
      'Settlement record b1: yes count finer than 0.01, count check skipped.',
    ]));
  });

  it('names a lot left out of the year, with its reason', () => {
    const r = recordsYear([buy('b1', 1_000_000_000_000, 4000, '2026-03-01T15:00:00Z'), sell('s1', 1_000_000_000_000, 10_000, '2026-04-01T15:00:00Z')], [], 2026, NOW);
    expect(r.lots).toBe(0);
    expect(r.problems.lines).toEqual([`10000000000 ${KXA} YES opened by fill b1 is left out of the 2026 report: a product or the gain is past a safe integer.`]);
  });

  it('keeps the first 200 lines and the full count', () => {
    const fills = Array.from({ length: 250 }, (_, i) => buy(`bad${i}`, 0, 4000, '2026-03-01T15:00:00Z'));
    const r = recordsYear(fills, [], 2026, NOW);
    expect(r.problems.count).toBe(250);
    expect(r.problems.lines).toHaveLength(200);
  });

  it('never throws: unexpected input gives zero figures and one line', () => {
    const broken = { [Symbol.iterator]() { throw new Error('boom'); } } as unknown as ExportRecord[];
    const r = recordsYear(partial, broken, 2026, NOW);
    expect(r).toMatchObject({ year: 2026, years: [2026], lots: 0, proceeds: '0.00', openLots: 0, interest: null, credits: { total: '0.00', applied: 0 } });
    expect(recordsYear(partial, broken, 2025, NOW).years).toEqual([2026, 2025]); // the year asked stays in the list
    expect(r.problems).toEqual({ count: 1, lines: ["The year's figures couldn't be worked out."] });
  });
});

describe('interestRecord', () => {
  it('is a record of kind interest, keyed by the year, with entered_ms in its raw', () => {
    expect(interestRecord(2026, '12.34', 1_700_000_000_000)).toEqual({
      kind: 'interest',
      key: '2026',
      receivedAtMs: 1_700_000_000_000,
      recordTimeMs: 1_700_000_000_000,
      raw: '{"year":2026,"amount_dollars":"12.34","entered_ms":1700000000000}',
    });
  });

  it('keeps no amount as null', () => {
    expect(JSON.parse(interestRecord(2026, null, 5).raw)).toEqual({ year: 2026, amount_dollars: null, entered_ms: 5 });
  });

  it('typing the same amount again gives a different raw, so the store keeps a new version', () => {
    expect(interestRecord(2026, '12.34', 1000).raw).not.toBe(interestRecord(2026, '12.34', 2000).raw);
  });
});
